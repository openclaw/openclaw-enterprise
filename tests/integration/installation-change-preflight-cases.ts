import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import Type from "typebox";
import { Check } from "typebox/value";

import {
  loadInstallationConfiguration,
  loadStartupConfigurationSnapshot,
} from "../../apps/controller/src/composition/installation-config.ts";
import { captureChild } from "../helpers/child-processes.ts";
import { compileCacheEnvironment } from "../helpers/compile-cache.ts";
import { startupDiagnostic } from "./configuration-startup-resolution-cases.ts";
import type { KubernetesComputeDriverOptions } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { selectedImageMigrationEntry } from "../../scripts/lib/selected-image-migration.ts";
import {
  createCredentialProxyInstallationConfiguration,
  createInstallationDriverConfiguration as installation,
} from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import {
  parseProductionChart,
  renderProductionChart,
  type ChartValues,
} from "../helpers/production-chart.ts";

type CheckResult = { status: number | null; stdout: string; stderr: string };
type CheckEnvironment = (directory: string) => Record<string, string>;
type RunCheck = (
  t: TestContext,
  configuration: object,
  files?: Record<string, string>,
  environment?: CheckEnvironment,
) => Promise<CheckResult & { directory: string }>;
type RunHook = (
  t: TestContext,
  configuration: object,
  options: { refusal: { phase: string; expected: (directory: string) => string } },
) => Promise<CheckResult>;

const namedEnvironment = Type.Array(
  Type.Object({ name: Type.String(), value: Type.Optional(Type.String()) }),
);
const namedContainer = Type.Object({
  name: Type.String(),
  args: Type.Optional(Type.Array(Type.String())),
  env: Type.Optional(namedEnvironment),
});
const initializationJob = Type.Object({
  kind: Type.Literal("Job"),
  metadata: Type.Object({ labels: Type.Record(Type.String(), Type.String()) }),
  spec: Type.Object({
    template: Type.Object({ spec: Type.Object({ initContainers: Type.Array(namedContainer) }) }),
  }),
});
const apiDeployment = Type.Object({
  kind: Type.Literal("Deployment"),
  metadata: Type.Object({ name: Type.Literal("openclaw-enterprise-api") }),
  spec: Type.Object({
    template: Type.Object({ spec: Type.Record(Type.String(), Type.Unknown()) }),
  }),
});
const checkContainer = Type.Object({
  name: Type.Literal("installation-check"),
  args: Type.Array(Type.String()),
  env: Type.Array(Type.Object({ name: Type.String(), value: Type.String() })),
});
const migrationContainer = Type.Object({
  name: Type.Literal("migration"),
  args: Type.Array(Type.String()),
});
const controllerDeployment = Type.Object({
  kind: Type.Literal("Deployment"),
  spec: Type.Object({
    template: Type.Object({ spec: Type.Object({ containers: Type.Array(namedContainer) }) }),
  }),
});

function findInitializationJob(objects: readonly unknown[]) {
  const job = objects.find((object) => {
    const resource = asRecord(object);
    return (
      resource?.kind === "Job" &&
      asRecord(asRecord(resource.metadata)?.labels)?.["app.kubernetes.io/component"] ===
        "initialization"
    );
  });
  assert.ok(
    Check(initializationJob, job),
    "Expected the chart's initialization Job and init containers",
  );
  return job;
}

function findCheck(job: ReturnType<typeof findInitializationJob>) {
  const [check] = job.spec.template.spec.initContainers;
  assert.ok(
    Check(checkContainer, check),
    "Expected the first initialization container to run the installation check",
  );
  return check;
}

export async function renderPreflightChart(values: ChartValues, isUpgrade: boolean) {
  const objects = await parseProductionChart(
    (await renderProductionChart(values, { isUpgrade })).stdout,
  );
  const job = findInitializationJob(objects);
  const api = objects.find((object) => {
    const resource = asRecord(object);
    return (
      resource?.kind === "Deployment" &&
      asRecord(resource.metadata)?.name === "openclaw-enterprise-api"
    );
  });
  assert.ok(Check(apiDeployment, api), "Expected the chart's API Deployment and Pod spec");
  return { job, hook: job.spec.template.spec, api: api.spec.template.spec };
}

export async function argoReconciliationCase() {
  // Both revisions use Helm's install render, as Argo does even on subsequent syncs.
  const id = "ins_11111111-1111-4111-8111-111111111111";
  const bootstrap = {
    "installation.argoCD.phase": "bootstrap",
    "installation.argoCD.installationId": "",
    "worker.replicaCount": 0,
  };
  const verify = {
    "installation.argoCD.phase": "verify",
    "installation.argoCD.installationId": id,
  };
  for (const [values, fresh] of [
    [bootstrap, true],
    [verify, false],
  ] as const) {
    const objects = await parseProductionChart((await renderProductionChart(values)).stdout);
    const job = findInitializationJob(objects);
    const pod = job.spec.template.spec;
    const annotations = (wave: string) => ({ "argocd.argoproj.io/sync-wave": wave });
    for (const [name, wave] of [
      ["oce-bootstrap-isolation", "-30"],
      ["openclaw-enterprise-initialization", "-20"],
    ] as const) {
      const resource = objects.find((item) => asRecord(asRecord(item)?.metadata)?.name === name);
      assert.deepEqual(asRecord(asRecord(resource)?.metadata)?.annotations, annotations(wave));
    }
    // A missing volume alone would miss an env.valueFrom or another workload
    // reading the reserved administrator Secret.
    assert.equal(JSON.stringify(objects).includes('"occ-bootstrap-credentials"'), fresh);
    const metadata = asRecord(job.metadata);
    assert.equal(metadata?.name, fresh ? "oce-bootstrap" : "oce-verify");
    assert.deepEqual(
      metadata?.annotations,
      fresh
        ? {
            ...annotations("-10"),
            "argocd.argoproj.io/sync-options": "Prune=false,Delete=false",
            "argocd.argoproj.io/compare-options": "IgnoreExtraneous",
          }
        : {
            ...annotations("-10"),
            "argocd.argoproj.io/hook": "Sync",
            "argocd.argoproj.io/hook-delete-policy": "BeforeHookCreation",
          },
    );
    const [check, migration] = pod.initContainers;
    assert.equal(check?.name, "installation-check");
    assert.ok(migration);
    assert.equal(migration.name, "migration");
    assert.deepEqual(migration.args, [
      ...selectedImageMigrationEntry,
      ...(fresh ? ["--expect-empty"] : ["--require-current-for-installation", id]),
    ]);
    assert.ok(
      Check(
        Type.Object({
          containers: Type.Array(namedContainer),
          volumes: Type.Array(Type.Object({ name: Type.String() })),
        }),
        pod,
      ),
    );
    const [administrator] = pod.containers;
    assert.ok(administrator);
    assert.equal(administrator.name, "bootstrap");
    assert.deepEqual(administrator.args, [
      "scripts/bootstrap-installation.mjs",
      ...(fresh ? ["--require-fresh"] : ["--verify-existing", id]),
    ]);
    assert.equal(
      pod.volumes.some(({ name }) => name === "bootstrap-credentials"),
      fresh,
    );
    assert.equal(
      administrator.env?.some(({ name }) => name.endsWith("_INPUT_FILE")),
      fresh,
    );
  }
  // The Application pins the ID even if the site omits, misspells or reverts the phase.
  const bound = { "installation.argoCD.installationId": id };
  await assert.rejects(renderProductionChart(bound), /phase must be/);
  await assert.rejects(
    renderProductionChart({ ...bound, "installation.argocd.phase": "verify" }),
    /phase must be/,
  );
  await assert.rejects(renderProductionChart({ ...bootstrap, ...bound }), /empty installationId/);
  await assert.rejects(
    renderProductionChart({ ...bootstrap, "worker.replicaCount": 1 }),
    /replicaCount=0/,
  );
  await assert.rejects(
    renderProductionChart({ ...verify, "installation.argoCD.installationId": "" }),
    /recorded installation/,
  );
  await assert.rejects(
    renderProductionChart({
      ...verify,
      "auth.secretName": "occ-bootstrap-credentials",
      "auth.secretKey": "admin-service-key",
    }),
    /dedicated Secret/,
  );
  await assert.rejects(renderProductionChart(verify, { isUpgrade: true }), /dedicated Argo CD/);
  await assert.rejects(
    renderProductionChart({ ...bootstrap, "installation.attemptId": "install" }),
    /dedicated Argo CD/,
  );
  await assert.rejects(
    renderProductionChart({
      ...verify,
      "repositoryCredentials.enabled": "true",
      "repositoryCredentials.registryConfigMapName": "repository-registry-v1",
      "repositoryCredentials.appKeySecretName": "repository-app-key",
      "repositoryCredentials.preparedCustodySecretName": "repository-custody",
      "repositoryCredentials.image": `registry.example.invalid/controller@sha256:${"a".repeat(64)}`,
    }),
    /repositoryCredentials\.serviceName must be explicit during upgrades/,
  );
}

export async function separateDatabaseUpgradeCase() {
  const values = { "database.upgradeMigration": "separate" };
  for (const isUpgrade of [false, true]) {
    const { hook } = await renderPreflightChart(values, isUpgrade);
    const migration = hook.initContainers.find(({ name }) => name === "migration");
    assert.ok(
      Check(migrationContainer, migration),
      "Expected the migration init container and arguments",
    );
    assert.deepEqual(migration.args, [
      ...selectedImageMigrationEntry,
      isUpgrade ? "--require-current" : "--expect-empty",
    ]);
  }
  await assert.rejects(
    renderPreflightChart({ "database.upgradeMigration": "seperate" }, true),
    /must be hook or separate/,
  );
}

export async function malformedComputeCase(
  t: TestContext,
  runCheck: RunCheck,
  checkScript: string,
  makeInstallation: typeof installation,
) {
  const { job } = await renderPreflightChart({}, false);
  const check = findCheck(job);
  assert.equal(check.name, "installation-check");
  assert.deepEqual(check.args, ["--input-type=module", "-e", checkScript]);
  const environment = () =>
    Object.fromEntries(
      check.env
        .filter(({ name }) => name !== "OCC_CONFIG_PATH")
        .map(({ name, value }) => [name, value]),
    );
  const configuration = makeInstallation();
  const accepted = await runCheck(t, configuration, {}, environment);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(accepted.stdout, "installation-startup-ready\n");
  configuration.drivers.compute.configuration.network.gatewayTrustedProxyCidrs = [];
  const refused = await runCheck(t, configuration, {}, environment);
  assert.equal(refused.status, 1);
  assert.match(
    refused.stderr,
    /DRIVER_CONFIGURATION_INVALID.*\/network\/gatewayTrustedProxyCidrs.*INVALID_FORMAT/,
  );
  assert.equal(refused.stdout, "");
}

export async function acceptedStartupCase(t: TestContext, runCheck: RunCheck) {
  const configuration = {
    ...installation(),
    presets: { includeDefaults: true, files: ["presets/team.json"] },
  };
  const result = await runCheck(
    t,
    configuration,
    {
      "presets/team.json": JSON.stringify({ name: "Team Codex", template: {} }),
      "unavailable-transport.mjs": `
        import { registerHooks } from "node:module";
        registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === "@grpc/grpc-js") {
              throw new Error("OpenShell transport is unavailable");
            }
            return nextResolve(specifier, context);
          },
        });
      `,
    },
    (directory) => ({
      OCC_CONSOLE_THEME_DIR: resolve("deploy/examples/console-theme"),
      NODE_OPTIONS: `--import=${pathToFileURL(join(directory, "unavailable-transport.mjs")).href}`,
    }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "installation-startup-ready\n");
  assert.equal(result.stderr, "");
}

function controllerEnvironment(objects: readonly unknown[], component: "api" | "worker") {
  const container = objects
    .filter((entry) => Check(controllerDeployment, entry))
    .flatMap((deployment) => deployment.spec.template.spec.containers)
    .find(({ name }) => name === component);
  assert.ok(container?.env);
  const settings = new Set([
    "OCC_CHART_GATEWAY_ROUTING",
    "OCC_CHART_OPENSHELL_CLIENT_DIR",
    "OCC_CHART_OPENSHELL_OPERATOR_DIR",
    "OCC_CHART_OPENSHELL_OPERATOR_MOUNTED",
    "OCC_AUTH_BASE_URL",
    "OCC_AGENT_NATIVE_ADMIN_DOMAIN",
    "OCC_AGENT_NATIVE_ADMIN_SESSION_MODE",
  ]);
  const environment: Record<string, string> = {};
  for (const { name, value } of container.env) {
    if (settings.has(name)) {
      assert.ok(value || (name === "OCC_CHART_OPENSHELL_OPERATOR_DIR" && value === ""));
      assert.ok(!Object.hasOwn(environment, name), `Duplicate ${name} on ${component}`);
      environment[name] = value;
    }
  }
  return environment;
}

export async function openShellClientCase(t: TestContext, runCheck: RunCheck) {
  const objects = await parseProductionChart(
    (
      await renderProductionChart(
        {
          "backend.openshell.clientSecretName": "management-client",
          "backend.openshell.operatorSecretName": "operator-client",
          "backend.openshell.operatorWorkerOnly": true,
        },
        { isUpgrade: true },
      )
    ).stdout,
  );
  const check = findCheck(findInitializationJob(objects));
  const hook = Object.fromEntries(
    check.env
      .filter(({ name }) => name.startsWith("OCC_CHART_"))
      .map(({ name, value }) => [name, value]),
  );
  const dir = "/etc/openclaw/openshell";
  const operator = "/etc/openclaw/openshell-operator";
  const base = createCredentialProxyInstallationConfiguration();
  const [gateway] = base.backend;
  const auth = {
    mode: "mtls",
    certificatePath: `${dir}/tls.crt`,
    privateKeyPath: `${dir}/tls.key`,
  };
  const candidate = (changes: object) => ({
    ...base,
    backend: [
      {
        ...gateway,
        configuration: {
          endpoint: gateway.configuration.endpoint,
          operatorTls: {
            certificatePath: `${operator}/tls.crt`,
            privateKeyPath: `${operator}/tls.key`,
          },
          auth,
          rootCertificatePath: `${dir}/ca.crt`,
          ...changes,
        },
      },
    ],
  });

  const oidc = (clientSecretPath: string) =>
    candidate({
      auth: {
        mode: "oidcClientCredentials",
        tokenUrl: "https://issuer.example.test/token",
        clientId: "management",
        clientSecretPath,
      },
    });
  const badKey = candidate({ auth: { ...auth, privateKeyPath: `${dir}/tls.crt` } });
  const refused = await runCheck(t, badKey, {}, () => hook);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /CHART_LISTENER_MISMATCH.*auth\.privateKeyPath.*tls\.key/);
  const split = candidate({ auth: { ...auth, certificatePath: `${dir}-external/client.pem` } });
  const accepted = await runCheck(t, split, {}, () => hook);
  assert.equal(accepted.status, 0, accepted.stderr);

  for (const role of ["installation-check", "api", "worker"] as const) {
    const environment = role === "installation-check" ? hook : controllerEnvironment(objects, role);
    assert.equal(environment.OCC_CHART_OPENSHELL_CLIENT_DIR, dir);
    assert.equal(environment.OCC_CHART_OPENSHELL_OPERATOR_DIR, operator);
    assert.equal(
      environment.OCC_CHART_OPENSHELL_OPERATOR_MOUNTED,
      role === "api" ? "false" : undefined,
    );
    const load = (configuration: object) =>
      loadInstallationFile(t, configuration, {
        environment,
        ...(role === "installation-check" ? {} : { processRole: role }),
      });
    await load(candidate({}));
    await load(split);
    await load(oidc("/etc/openclaw/issuer/client-secret"));
    for (const [config, field] of [
      [badKey, "auth/privateKeyPath"],
      [candidate({ auth: { ...auth, privateKeyPath: `${dir}/./tls.key` } }), "auth/privateKeyPath"],
      [oidc(`${dir}/client-secret`), "auth/clientSecretPath"],
      [oidc(`${operator}/client-secret`), "auth/clientSecretPath"],
      [
        candidate({ auth: { ...auth, certificatePath: `${dir}/missing.crt` } }),
        "auth/certificatePath",
      ],
      [candidate({ rootCertificatePath: `${dir}/tls.crt` }), "rootCertificatePath"],
      [candidate({ auth: { mode: "bearerTokenFile", path: `${dir}/token` } }), "auth/path"],
    ] as const) {
      await assert.rejects(load(config), {
        code: "CHART_LISTENER_MISMATCH",
        path: `/backend/0/configuration/${field}`,
      });
    }
  }

  // Custom layouts without a chart mount may choose their own filenames.
  await loadInstallationFile(t, badKey);
}

export async function gatewayRoutingCase(
  t: TestContext,
  runCheck: RunCheck,
  gatewayValues: ChartValues,
) {
  const sandbox = { hostname: "*.public.example.test", purpose: "sandbox" };
  const channels = { hostname: "channels.public.example.test", purpose: "channels" };
  for (const domains of [undefined, [], [sandbox], [channels], [channels, sandbox]]) {
    const enabled = domains !== undefined;
    const custom = domains?.length === 2;
    const values: Record<string, string | number | boolean | null> = enabled
      ? { ...gatewayValues }
      : {};
    if (domains?.length) {
      values["gatewayRouting.public.tlsSecretName"] = "public-tls";
      values["gatewayRouting.public.ingressPeers[0].ipBlock.cidr"] = "192.0.2.12/32";
      domains.forEach(({ hostname, purpose }, index) => {
        values[`gatewayRouting.public.domains[${index}].hostname`] = hostname;
        values[`gatewayRouting.public.domains[${index}].purpose`] = purpose;
      });
    }
    if (custom) {
      Object.assign(values, {
        "gatewayRouting.gatewayName": "private-agents",
        "gatewayRouting.envoyNamespace": "private-proxy",
        "gatewayRouting.private.hostname": "agents.internal.example",
        "gatewayRouting.private.endpointPort": 9443,
        "gatewayRouting.private.listenerPort": 444,
        "gatewayRouting.public.externalPort": 7443,
        "gatewayRouting.tenantGatewayPort": 9080,
      });
    }
    const namespace = custom ? "team-control" : "openclaw-system";
    const objects = await parseProductionChart(
      (await renderProductionChart(values, { isUpgrade: true, namespace })).stdout,
    );
    const check = findCheck(findInitializationJob(objects));
    const hookEnvironment = Object.fromEntries(
      check.env
        .filter(({ name }) => name !== "OCC_CONFIG_PATH")
        .map(({ name, value }) => [name, value]),
    );
    const configuration = installation();
    const compute = configuration.drivers.compute.configuration;
    if (enabled) {
      Reflect.deleteProperty(compute.network, "gatewayClients");
      compute.network.gatewayPort = custom ? 9080 : 8080;
    }
    const expected = enabled
      ? {
          gatewayName: custom ? "private-agents" : "oce-agent-gateways",
          gatewayNamespace: namespace,
          envoyNamespace: custom ? "private-proxy" : "envoy-gateway-system",
          ...(custom && { hostname: "agents.internal.example" }),
          endpointPort: custom ? 9443 : 443,
          envoyHttpsTargetPort: custom ? 10444 : 10443,
          public: { domains, externalPort: custom ? 7443 : 443 },
        }
      : undefined;

    const accepted = await runCheck(t, configuration, {}, () => hookEnvironment);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout, "installation-startup-ready\n");
    const mounted = join(accepted.directory, "installation.yaml");
    const startupConfiguration = await loadStartupConfigurationSnapshot({
      mode: "production",
      environment: { OCC_CONFIG_PATH: mounted },
    });
    for (const component of ["installation-check", "api", "worker"] as const) {
      const environment =
        component === "installation-check"
          ? hookEnvironment
          : controllerEnvironment(objects, component);
      const runtime = await loadInstallationConfiguration({
        mode: "production",
        environment,
        startupConfiguration,
      });
      const selected = runtime?.installation.drivers.compute;
      assert.ok(selected?.startupConfiguration, "Driver inspection must include effective routing");
      assert.deepEqual(selected.configuration.gatewayRouting, expected);
      assert.deepEqual(selected.startupConfiguration.gatewayRouting, expected);
      assert.deepEqual(
        startupConfiguration.configuration,
        configuration,
        "Keep the mounted Installation unchanged",
      );

      if (component === "installation-check") {
        continue;
      }
      // Boot each process through composition. The closed database port stops startup
      // before any live state is needed and distinguishes success from a settings refusal.
      const api = component === "api";
      const child = await captureChild(
        process.execPath,
        [`apps/controller/src/${api ? "server" : "worker"}.mjs`],
        {
          env: {
            PATH: process.env.PATH,
            ...compileCacheEnvironment,
            NODE_ENV: "production",
            OCC_DATABASE_URL: "postgresql://127.0.0.1:1/occ",
            OCC_CONFIG_PATH: mounted,
            ...(api && {
              OCC_HOST: "192.0.2.10",
              OCC_PORT: "8080",
              OCC_AUTH_SECRET: "production-auth-secret-with-at-least-32-characters",
            }),
            ...environment,
          },
          timeout: 30_000,
        },
      );
      assert.equal(child.status, 1, child.stderr);
      assert.equal(
        startupDiagnostic(child.stderr, api ? "startup-error" : "worker.startup-error").code,
        "PERSISTENCE_UNAVAILABLE",
        child.stderr,
      );
    }

    // Reject duplicate ownership even when both sources match or the chart disables routing.
    if (!enabled || domains.length === 0) {
      Object.assign(compute, { gatewayRouting: expected ?? null });
      const refused = await runCheck(t, configuration, {}, () => hookEnvironment);
      assert.equal(refused.status, 1);
      assert.match(
        refused.stderr,
        /CHART_LISTENER_MISMATCH.*Remove the entire drivers.compute.configuration.gatewayRouting/,
      );
    }
  }
}

export async function refusalDetailsCase(t: TestContext, runHook: RunHook) {
  const prefix = "installation-check: API and worker startup would refuse the Installation";
  // D407: presets.files names a file the image lacks.
  const missing = { ...installation(), presets: { files: ["presets/missing.json"] } };
  const absent = await runHook(t, missing, {
    refusal: {
      phase: "missing-preset",
      expected: (directory) =>
        `${prefix} (PRESET_FILE_INVALID): presets.files: Preset file ${join(directory, "presets/missing.json")} is unavailable.\n`,
    },
  });
  assert.equal(absent.stdout, "");

  // A loader message that already names the key is not prefixed twice.
  const blank = { ...installation(), presets: { files: ["  "] } };
  await runHook(t, blank, {
    refusal: {
      phase: "blank-preset",
      expected: () =>
        `${prefix} (PRESET_FILE_INVALID): presets.files entries must be nonempty file paths.\n`,
    },
  });

  // Other startup refusals keep the loader's message, which names the setting.
  const observability = { ...installation(), observability: { url: "ftp://metrics.example.test" } };
  await runHook(t, observability, {
    refusal: {
      phase: "invalid-observability",
      expected: () =>
        `${prefix}: observability.url must be an absolute HTTP or HTTPS URL without credentials or a fragment.\n`,
    },
  });
}

export async function refusedThemeCase(t: TestContext, runCheck: RunCheck) {
  // A valid Installation with a bad bundle: the API's own loader fails the hook, so the
  // upgrade stops before the API rolls instead of at API startup.
  const themed = await runCheck(
    t,
    installation(),
    { "theme/theme.json": JSON.stringify({ schemaVersion: 1, colors: { accent: "blue" } }) },
    (directory) => ({ OCC_CONSOLE_THEME_DIR: join(directory, "theme") }),
  );
  assert.equal(themed.status, 1);
  assert.equal(themed.stdout, "");
  assert.equal(
    themed.stderr,
    "installation-check: API startup would refuse (CONSOLE_THEME_INVALID): Console theme: colors must use supported roles and six- or eight-digit hex colors.\n",
  );
}

export async function leftoverBrokerPeerCase(t: TestContext, runCheck: RunCheck) {
  // Finding 2212: an Installation that left native repository delivery but kept the Compute
  // broker peer made every stop, retire and delete list Secrets the chart no longer lets the
  // worker list. The hook refuses it before migration, so the old Pods keep serving.
  const leftover = installation();
  const network: typeof leftover.drivers.compute.configuration.network & {
    repositoryCredentials?: NonNullable<
      KubernetesComputeDriverOptions["network"]["repositoryCredentials"]
    >;
  } = leftover.drivers.compute.configuration.network;
  network.repositoryCredentials = {
    namespace: "openclaw-system",
    podLabels: {
      "app.kubernetes.io/name": "openclaw-enterprise",
      "app.kubernetes.io/component": "worker",
    },
    port: 8443,
  };
  const refused = await runCheck(t, leftover);
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, "");
  assert.equal(
    refused.stderr,
    // The same code and field detail as the API and worker startup logs (finding 2226).
    'installation-check: API and worker startup would refuse the Installation: DRIVER_CONFIGURATION_INVALID: [{"path":"/drivers/compute/configuration/network/repositoryCredentials","code":"INVALID_VALUE","message":"drivers.compute.configuration.network.repositoryCredentials requires repository.nativeSender; remove it for other delivery modes."}]\n',
  );
  // The documented recovery deletes only the peer; the rest of the Installation is unchanged.
  delete network.repositoryCredentials;
  const recovered = await runCheck(t, leftover);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(recovered.stdout, "installation-startup-ready\n");
}
