import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import Type from "typebox";
import { Check } from "typebox/value";

import type {
  KubernetesComputeDriverOptions,
  KubernetesGatewayRoutingOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type { OpenShellBackendDefinition } from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { selectedImageMigrationEntry } from "../../scripts/lib/selected-image-migration.ts";
import {
  createCredentialProxyInstallationConfiguration,
  createInstallationDriverConfiguration as installation,
} from "../helpers/installation-driver-configuration.ts";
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
) => Promise<CheckResult>;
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
const openShellDeployment = Type.Object({
  kind: Type.Literal("Deployment"),
  metadata: Type.Object({ name: Type.String() }),
  spec: Type.Object({
    template: Type.Object({
      spec: Type.Object({
        containers: Type.Array(
          Type.Intersect([
            namedContainer,
            Type.Object({
              volumeMounts: Type.Optional(
                Type.Array(
                  Type.Object({
                    name: Type.String(),
                    mountPath: Type.String(),
                    readOnly: Type.Optional(Type.Boolean()),
                  }),
                ),
              ),
            }),
          ]),
        ),
        volumes: Type.Array(
          Type.Object({
            name: Type.String(),
            secret: Type.Optional(
              Type.Object({
                secretName: Type.String(),
                items: Type.Optional(
                  Type.Array(Type.Object({ key: Type.String(), path: Type.String() })),
                ),
              }),
            ),
          }),
        ),
      }),
    }),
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
const gatewayResource = Type.Object({
  kind: Type.Literal("Gateway"),
  spec: Type.Object({
    listeners: Type.Array(
      Type.Object({ name: Type.String(), hostname: Type.Optional(Type.String()) }),
    ),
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

export async function openShellClientPathsCase(t: TestContext, runCheck: RunCheck) {
  const client = "/etc/openclaw/openshell";
  const operator = "/etc/openclaw/openshell-operator";
  const clientSecretName = "synthetic-client";
  const operatorSecretName = "synthetic-operator";
  const values = {
    "backend.openshell.clientSecretName": clientSecretName,
    "backend.openshell.operatorSecretName": operatorSecretName,
  };
  const rendered = await renderProductionChart(values, { isUpgrade: true });
  const objects = await parseProductionChart(rendered.stdout);
  const check = findCheck(findInitializationJob(objects));
  const expectedEnvironment = {
    OCC_CHART_OPENSHELL_CLIENT_DIRECTORY: client,
    OCC_CHART_OPENSHELL_OPERATOR_DIRECTORY: operator,
  };
  const mountEnvironment = (env: ReadonlyArray<{ name: string; value?: string }> = []) =>
    Object.fromEntries(
      env.flatMap<[string, string]>(({ name, value }) =>
        Object.hasOwn(expectedEnvironment, name) && value !== undefined ? [[name, value]] : [],
      ),
    );
  const environment = mountEnvironment(check.env);
  assert.deepEqual(environment, expectedEnvironment);

  for (const role of ["api", "worker"]) {
    const deployment = objects.find(
      (object) =>
        asRecord(asRecord(object)?.metadata)?.name === `openclaw-enterprise-${role}` &&
        asRecord(object)?.kind === "Deployment",
    );
    assert.ok(Check(openShellDeployment, deployment));
    const { volumes, containers } = deployment.spec.template.spec;
    const container = containers.find(({ name }) => name === role);
    assert.ok(container);
    assert.deepEqual(mountEnvironment(container.env), environment);
    const mounts = container.volumeMounts ?? [];
    const assertMount = (name: string, mountPath: string, secretName: string, files: string[]) => {
      assert.deepEqual(
        mounts.find((mount) => mount.name === name),
        {
          name,
          mountPath,
          readOnly: true,
        },
      );
      const secret = volumes.find((volume) => volume.name === name)?.secret;
      assert.ok(secret);
      assert.equal(secret.secretName, secretName);
      assert.deepEqual(
        secret.items,
        files.map((file) => ({ key: file, path: file })),
      );
    };
    assertMount("openshell-client", client, clientSecretName, ["ca.crt", "tls.crt", "tls.key"]);
    if (role === "api") {
      assertMount("openshell-operator", operator, operatorSecretName, ["tls.crt", "tls.key"]);
    } else {
      assert.equal(
        mounts.find(({ name }) => name === "openshell-operator"),
        undefined,
      );
      assert.equal(
        volumes.find(({ name }) => name === "openshell-operator"),
        undefined,
      );
    }
  }

  const base = createCredentialProxyInstallationConfiguration();
  const [backend] = base.backend;
  const auth = {
    mode: "mtls" as const,
    certificatePath: `${client}/tls.crt`,
    privateKeyPath: `${client}/tls.key`,
  };
  const operatorTls = {
    certificatePath: `${operator}/tls.crt`,
    privateKeyPath: `${operator}/tls.key`,
  };
  const managed = {
    endpoint: backend.configuration.endpoint,
    auth,
    operatorTls,
    rootCertificatePath: `${client}/ca.crt`,
  };
  const hookEnv = () => environment;
  const run = (
    configuration: OpenShellBackendDefinition["configuration"],
    chartEnvironment: CheckEnvironment = hookEnv,
  ) => runCheck(t, { ...base, backend: [{ ...backend, configuration }] }, {}, chartEnvironment);

  // The hook reads the Installation, while the serving roles read TLS files only when used.
  const external = "/etc/openclaw/openshell-external";
  const externalAuth = {
    mode: "mtls" as const,
    certificatePath: `${external}/client.crt`,
    privateKeyPath: `${external}/client.key`,
  };
  for (const configuration of [
    managed,
    { ...managed, auth: { ...auth, certificatePath: externalAuth.certificatePath } },
    {
      ...managed,
      auth: externalAuth,
      operatorTls: {
        certificatePath: `${external}/operator.crt`,
        privateKeyPath: `${external}/operator.key`,
      },
      rootCertificatePath: `${external}/ca.crt`,
    },
    { ...managed, auth: { mode: "bearerTokenFile" as const, path: `${external}/token` } },
  ]) {
    const accepted = await run(configuration);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(accepted.stdout, "installation-startup-ready\n");
    assert.equal(accepted.stderr, "");
  }

  const wrongCertificate = `${client}/missing-client.crt`;
  const invalid = [
    [
      { ...managed, auth: { ...auth, certificatePath: wrongCertificate } },
      "auth.certificatePath",
      `${client}/tls.crt`,
    ],
    [
      { ...managed, auth: { ...auth, privateKeyPath: `${client}/tls.crt` } },
      "auth.privateKeyPath",
      `${client}/tls.key`,
    ],
    [
      { ...managed, rootCertificatePath: `${client}/tls.crt` },
      "rootCertificatePath",
      `${client}/ca.crt`,
    ],
    [
      { ...managed, auth: { ...auth, certificatePath: operatorTls.certificatePath } },
      "auth.certificatePath",
      `outside ${operator}`,
    ],
    [
      { ...managed, operatorTls: { ...operatorTls, privateKeyPath: auth.privateKeyPath } },
      "operatorTls.privateKeyPath",
      `outside ${client}`,
    ],
    [
      { ...managed, operatorTls: { ...operatorTls, privateKeyPath: `${operator}/tls.crt` } },
      "operatorTls.privateKeyPath",
      `${operator}/tls.key`,
    ],
    [
      { ...managed, auth: { mode: "bearerTokenFile" as const, path: `${client}/token` } },
      "auth.path",
      `outside ${client}`,
    ],
  ] as const;
  for (const [configuration, field, expected] of invalid) {
    const refused = await run(configuration);
    assert.equal(refused.status, 1, refused.stderr);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /CHART_LISTENER_MISMATCH/);
    assert.ok(refused.stderr.includes(`backend[0].configuration.${field}`), refused.stderr);
    assert.ok(refused.stderr.includes(expected), refused.stderr);
    assert.ok(!refused.stderr.includes(wrongCertificate), refused.stderr);
  }

  // Without chart ownership the configured filenames may come from custom packaging.
  const unmounted = await renderProductionChart({}, { isUpgrade: true });
  const customCheck = findCheck(
    findInitializationJob(await parseProductionChart(unmounted.stdout)),
  );
  const customEnvironment = mountEnvironment(customCheck.env);
  assert.deepEqual(customEnvironment, {});
  const custom = await run(invalid[0][0], () => customEnvironment);
  assert.equal(custom.status, 0, custom.stderr);
  assert.equal(custom.stdout, "installation-startup-ready\n");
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

type MutableRouting = {
  gatewayName: KubernetesGatewayRoutingOptions["gatewayName"];
  gatewayNamespace: KubernetesGatewayRoutingOptions["gatewayNamespace"];
  envoyNamespace: KubernetesGatewayRoutingOptions["envoyNamespace"];
  hostname?: KubernetesGatewayRoutingOptions["hostname"];
};
type Mismatch =
  | ["gatewayName" | "gatewayNamespace" | "envoyNamespace", string]
  | ["hostname", string | undefined];

export async function gatewayRoutingCase(
  t: TestContext,
  runCheck: RunCheck,
  gatewayValues: ChartValues,
) {
  for (const variant of ["default", "custom-automatic", "custom-hostname"]) {
    const custom = variant !== "default";
    const hostname = variant === "custom-hostname" ? "agents.internal.example" : undefined;
    const namespace = custom ? "team-control" : "openclaw-system";
    const gatewayName = custom ? "private-agents" : "oce-agent-gateways";
    const envoyNamespace = custom ? "private-proxy" : "envoy-gateway-system";
    const objects = await parseProductionChart(
      (
        await renderProductionChart(
          {
            ...gatewayValues,
            ...(custom
              ? {
                  "gatewayRouting.gatewayName": gatewayName,
                  "gatewayRouting.envoyNamespace": envoyNamespace,
                }
              : {}),
            ...(hostname === undefined ? {} : { "gatewayRouting.hostname": hostname }),
          },
          { isUpgrade: true, namespace },
        )
      ).stdout,
    );
    const gateway = objects.find((object) => asRecord(object)?.kind === "Gateway");
    assert.ok(Check(gatewayResource, gateway), "Expected the chart's Gateway listeners");
    const check = findCheck(findInitializationJob(objects));
    const environment = Object.fromEntries(
      check.env
        .filter(({ name }) => name === "OCC_CHART_GATEWAY_ROUTING")
        .map(({ name, value }) => [name, value]),
    );
    const base = installation();
    const network: Omit<typeof base.drivers.compute.configuration.network, "gatewayClients"> & {
      gatewayClients?: typeof base.drivers.compute.configuration.network.gatewayClients;
    } = { ...base.drivers.compute.configuration.network };
    delete network.gatewayClients;
    const routing: MutableRouting = {
      gatewayName,
      gatewayNamespace: namespace,
      envoyNamespace,
      ...(hostname === undefined ? {} : { hostname }),
    };
    const compute = { ...base.drivers.compute.configuration, network, gatewayRouting: routing };
    const configuration = {
      ...base,
      drivers: { ...base.drivers, compute: { ...base.drivers.compute, configuration: compute } },
    };

    // Both automatic Service DNS and custom routing must pass the actual chart hook.
    // An explicit spelling of the automatic hostname is equivalent to omitting it.
    const https = gateway.spec.listeners.find(({ name }) => name === "https");
    assert.ok(https, "Expected the chart's HTTPS Gateway listener");
    const hostnames = hostname === undefined ? [undefined, "", https.hostname] : [hostname];
    for (const selectedHostname of hostnames) {
      if (selectedHostname === undefined) {
        delete compute.gatewayRouting.hostname;
      } else {
        compute.gatewayRouting.hostname = selectedHostname;
      }
      const accepted = await runCheck(t, configuration, {}, () => environment);
      assert.equal(accepted.status, 0, accepted.stderr);
      assert.equal(accepted.stdout, "installation-startup-ready\n");
    }

    // Each mismatch previously passed startup, then sent Agent routes or clients to a
    // different Gateway. Refuse it before the upgrade replaces the serving API Pod.
    const mismatches: Mismatch[] = [
      ["gatewayName", "other-gateway"],
      ["gatewayNamespace", "other-namespace"],
      ["envoyNamespace", "other-namespace"],
      ["hostname", "other.example"],
      ...(hostname === undefined ? [] : [["hostname", undefined] satisfies Mismatch]),
    ];
    for (const [field, value] of mismatches) {
      const different = structuredClone(configuration);
      if (field === "hostname") {
        different.drivers.compute.configuration.gatewayRouting.hostname = value;
      } else {
        different.drivers.compute.configuration.gatewayRouting[field] = value;
      }
      const refused = await runCheck(t, different, {}, () => environment);
      assert.equal(refused.status, 1, `${field}: ${refused.stderr}`);
      assert.equal(refused.stdout, "");
      assert.match(refused.stderr, /\(CHART_LISTENER_MISMATCH\)/);
      assert.ok(refused.stderr.includes(`drivers.compute.configuration.gatewayRouting.${field}`));
      assert.doesNotMatch(refused.stderr, /other\.example|other-namespace|other-gateway/);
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
