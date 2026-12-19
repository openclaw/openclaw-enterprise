import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  cp,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:os";
import { dirname, join, sep, toNamespacedPath } from "node:path";
import test, { type TestContext } from "node:test";

import {
  loadInstallationConfiguration,
  type InstallationRuntimeDrivers,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import type { GitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import type { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { formatStartupConfigurationFailure } from "../../apps/controller/src/startup-failure.ts";
import type {
  BackendConfiguration,
  ChatGPTBackendDefinition,
  ErrorDetail,
  GitHubRepositoryCredentialBackendDefinition,
  OpenShellBackendDefinition,
} from "../../packages/contracts/src/index.ts";
import { InMemoryPlatformState, OpenClawController } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import type {
  createCredentialProxyInstallationConfiguration,
  createInstallationDriverConfiguration,
} from "../helpers/installation-driver-configuration.ts";
import { settled as waitForSiblings } from "../helpers/child-processes.ts";
import { installedDriverPackage } from "../helpers/installed-driver-package.ts";
import { startupDiagnostic } from "../helpers/startup-diagnostic.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

type StartupFixture = (
  context: TestContext,
  configuration?: Readonly<Record<string, unknown>>,
) => Promise<string>;

type StartupProcessDependencies = {
  captureChild: (
    program: string,
    args: string[],
    options: Pick<SpawnOptions, "cwd" | "env" | "timeout">,
  ) => Promise<unknown>;
  concurrencyLimit: () => (task: () => Promise<unknown>) => Promise<unknown>;
  compileCache: string;
};
type StartupProcesses = ReturnType<typeof createStartupProcesses>;
export type StartupSiblingWait = typeof waitForSiblings;
export type StartupProcessFixtures = Pick<StartupProcesses, "boot" | "productionServer"> & {
  fixture: StartupFixture;
};

type InstallationInput = Readonly<Record<string, unknown>> & {
  drivers: Readonly<Record<string, unknown>>;
};

type MutableComputeInstallation = InstallationInput & {
  drivers: {
    compute: {
      configuration: {
        servicePrincipalCredentials: { mode: string };
        resources: { namespace: { quota: Record<string, string> } };
      };
    };
  };
};
type InstallationFactory = () => MutableComputeInstallation;

type BaseInstallation = ReturnType<typeof createInstallationDriverConfiguration>;
type RepositoryBackendInput = {
  -readonly [
    K in keyof GitHubRepositoryCredentialBackendDefinition
  ]: GitHubRepositoryCredentialBackendDefinition[K];
} & { configuration: { registryPath: string } };
type RepositoryOptionsInput = {
  id: string;
  configuration: { sessionDurationSeconds: number };
  nativeSender: { controlSocket: string; publicCaPath: string };
  preparedGitHub: { custodyKeyPath: string; privateKeyPath: string };
};
type RepositoryStartupInput = BaseInstallation & {
  backend: [RepositoryBackendInput, ...RepositoryBackendInput[]];
  repository: RepositoryOptionsInput;
};
type CombinedRepositoryInput = Omit<RepositoryStartupInput, "backend" | "drivers"> & {
  backend: (RepositoryBackendInput | ChatGPTBackendDefinition)[];
  drivers: BaseInstallation["drivers"] & { service_account?: ChatGPTServiceAccountInput };
};

type RepositoryInstallation = Readonly<Record<string, unknown>> & {
  drivers: {
    compute: {
      configuration: { network: Record<string, unknown> };
    };
  };
  repository?: unknown;
  backend?: unknown;
};

type RepositoryFixture = (context: TestContext) => Promise<{
  configuration: RepositoryInstallation;
}>;

type StartupResult = Awaited<ReturnType<StartupProcesses["boot"]>>;
type ChatGPTInputSettings = {
  -readonly [K in keyof BackendConfiguration]: BackendConfiguration[K];
} & {
  apiKey?: string;
  adminKeyPath?: string;
};
type ChatGPTBackendInput = {
  id: string | number;
  type: string;
  package?: string;
  configuration: ChatGPTInputSettings;
  drivers: { service_account?: string };
};
type ChatGPTServiceAccountInput = { id: string; configuration: { backendId?: string } };

const workspaceId = "f7f33107-5fb9-4ee1-8922-3eae76b5b5a0";
const keyPath = "/tmp/nonexistent-occ-chatgpt-admin-key";
const unavailableDatabase = "postgresql://127.0.0.1:1/occ";

function isSignal(value: unknown): value is NodeJS.Signals {
  return typeof value === "string" && Object.hasOwn(constants.signals, value);
}

function checkedStartupCapture(capture: unknown) {
  const result = asRecord(capture);
  assert.ok(result, "startup child must report a process result");
  const { status, signal, stderr, stdout } = result;
  assert.ok(
    status === null || typeof status === "number",
    "startup child must report an exit status",
  );
  assert.ok(signal === null || isSignal(signal), "startup child must report an exit signal");
  assert.ok(typeof stdout === "string", "startup child must capture stdout as text");
  assert.ok(typeof stderr === "string", "startup child must capture stderr as text");
  return { status, signal, stdout, stderr };
}

async function settled<const T extends readonly Promise<unknown>[]>(promises: T) {
  // Wait even when a sibling fails, then read the fulfilled values in their original tuple order.
  const wait: (siblings: T) => Promise<unknown> = waitForSiblings;
  await wait(promises);
  return Promise.all(promises);
}

function productionEnvironment(configPath: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    OCC_CONFIG_PATH: configPath,
    OCC_DATABASE_URL: unavailableDatabase,
  };
}

export function createStartupProcesses({
  captureChild,
  concurrencyLimit,
  compileCache,
}: StartupProcessDependencies) {
  // The production listener and sign-in settings of the API boots that reach session auth.
  const productionServer = {
    OCC_HOST: "192.0.2.10",
    OCC_PORT: "8080",
    OCC_AUTH_SECRET: "production-auth-secret-with-at-least-32-characters",
    OCC_AUTH_BASE_URL: "https://console.example.test",
    OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.example.test",
  };

  // Boots run concurrently, about one per CPU. A boot killed at its timeout rejects with
  // the signal instead of reading as a wrong exit status. The timeout only guards against a
  // process that never exits: every boot here ends in a startup refusal within a second or two
  // on an idle machine, and on a loaded runner the same boot took more than 10 s.
  const limit = concurrencyLimit();
  async function boot(
    script: string,
    env: NodeJS.ProcessEnv,
    timeout = 30_000,
    nodeArguments: readonly string[] = [],
  ) {
    const capture = await limit(() =>
      captureChild(process.execPath, [...nodeArguments, script], {
        cwd: process.cwd(),
        env: { ...env, NODE_COMPILE_CACHE: compileCache },
        timeout,
      }),
    );
    const { signal, ...result } = checkedStartupCapture(capture);
    if (signal) {
      throw new Error(`${script} ended by ${signal} (timeout ${timeout} ms): ${result.stderr}`);
    }
    return result;
  }

  async function warmStartupProcesses(path: string): Promise<void> {
    const env = productionEnvironment(path);
    const boots = [
      boot("apps/controller/src/server.mjs", { ...env, ...productionServer }),
      boot("apps/controller/src/worker.mjs", env),
    ] as const;
    await waitForSiblings(boots);
    const [server, worker] = await Promise.all(boots);
    // A boot that stopped earlier would leave the composition modules uncached.
    const warmUp = "compile-cache warm-up";
    assert.equal(server.status, 1, warmUp);
    assert.equal(
      startupDiagnostic(server.stderr, "startup-error").code,
      "PERSISTENCE_UNAVAILABLE",
      warmUp,
    );
    assert.equal(worker.status, 1, warmUp);
    assert.equal(
      startupDiagnostic(worker.stderr, "worker.startup-error").code,
      "PERSISTENCE_UNAVAILABLE",
      warmUp,
    );
  }

  return { boot, productionServer, warmStartupProcesses };
}

function assertDriverRefusal(
  server: StartupResult,
  worker: StartupResult,
  details: readonly ErrorDetail[],
): void {
  for (const [result, event] of [
    [server, "startup-error"],
    [worker, "worker.startup-error"],
  ] as const) {
    assert.equal(result.status, 1, result.stderr);
    const diagnostic = startupDiagnostic(result.stderr, event);
    assert.equal(diagnostic.code, "DRIVER_CONFIGURATION_INVALID", result.stderr);
    assert.deepEqual(diagnostic.details, details);
  }
}

export function createChatGPTInstallation(installation: () => InstallationInput) {
  const backend: [ChatGPTBackendDefinition, ...ChatGPTBackendDefinition[]] = [
    {
      id: "openai",
      type: "chatgpt",
      configuration: { workspaceId, apiKeyPath: keyPath, credentialTtlSeconds: 3600 },
      drivers: { service_account: "chatgpt-service-accounts" },
    },
  ];
  const serviceAccount: ChatGPTServiceAccountInput = {
    id: "chatgpt-service-accounts",
    configuration: {},
  };
  const base = installation();
  return { ...base, backend, drivers: { ...base.drivers, service_account: serviceAccount } };
}

type ChatGPTStartupInput = ReturnType<typeof createChatGPTInstallation>;
type ChatGPTRefusalInput = Omit<ChatGPTStartupInput, "backend"> & {
  backend: [ChatGPTBackendInput, ...ChatGPTBackendInput[]];
};
type ChatGPTRefusal = [(input: ChatGPTRefusalInput) => void, RegExp];

function retiredChatGPTInstallation(installation: () => InstallationInput) {
  const { drivers, ...configuration } = installation();
  return {
    ...configuration,
    drivers: { ...drivers, service_account: { id: "chatgpt-service-accounts", configuration: {} } },
    integrations: {
      chatgpt: { workspaceId, adminKeyPath: keyPath, credentialTtlSeconds: 3600 },
    },
  };
}

export function assertChatGPTStartupMetadata(
  drivers: InstallationRuntimeDrivers | undefined,
): void {
  assert.ok(drivers);
  assert.deepEqual(drivers.installation.backend, [
    {
      id: "openai",
      type: "chatgpt",
      configuration: {
        workspaceId: "f7f33107-5fb9-4ee1-8922-3eae76b5b5a0",
        apiKeyPath: "/tmp/nonexistent-occ-chatgpt-admin-key",
        credentialTtlSeconds: 3600,
      },
      drivers: {
        service_account: "chatgpt-service-accounts",
      },
    },
  ]);
  const [backend] = drivers.installation.backend;
  assert.ok(backend);
  assert.equal(Object.hasOwn(backend.configuration, "adminKeyPath"), false);
  assert.deepEqual(drivers.installation.drivers.service_account, {
    id: "chatgpt-service-accounts",
  });
  assert.equal(Object.hasOwn(drivers, "serviceAccountDriver"), false);
  assert.equal(Object.hasOwn(drivers, "chatgptClient"), false);
}

export function registerChatGPTStartupRefusals(
  fixture: StartupFixture,
  installation: () => InstallationInput,
): void {
  test("ChatGPT startup rejects retired integrations and unsafe backend configuration", async (t) => {
    await assert.rejects(
      loadInstallationConfiguration({
        mode: "production",
        environment: {
          OCC_CONFIG_PATH: await fixture(t, retiredChatGPTInstallation(installation)),
        },
      }),
      /integrations is retired.*backend.*apiKeyPath/,
    );

    const refusals: ChatGPTRefusal[] = [
      [
        (value: Partial<ChatGPTRefusalInput>) => {
          delete value.backend;
        },
        /requires an owning backend/,
      ],
      [
        ({ drivers }: { drivers: Partial<ChatGPTRefusalInput["drivers"]> }) => {
          delete drivers.service_account;
        },
        /requires drivers\.service_account/,
      ],
      [
        (value) => delete value.backend[0].drivers.service_account,
        /drivers\.service_account.*required/,
      ],
      [
        (value) => (value.backend[0].configuration.workspaceId = "untrusted"),
        /workspaceId.*invalid/,
      ],
      [
        (value) => (value.backend[0].configuration.apiKeyPath = "relative-admin-key"),
        /absolute mounted file path/,
      ],
      [
        (value) => (value.backend[0].configuration.credentialTtlSeconds = 2_592_001),
        /between 1 and 2592000/,
      ],
      [
        (value) => (value.backend[0].configuration.apiKey = "plaintext-admin-key"),
        /plaintext credential|unsupported option/,
      ],
      [
        (value) => (value.backend[0].configuration.adminKeyPath = "/tmp/old-admin-key"),
        /adminKeyPath.*unsupported/,
      ],
      [
        (value) => (value.backend[0].id = " openai"),
        /backend\[0\]\.id must be a string of 1 to 200 characters with no leading or trailing whitespace and no control characters or line or paragraph separators\./,
      ],
      [
        (value) => (value.backend[0].id = "a".repeat(201)),
        /backend\[0\]\.id must be a string of 1 to 200/,
      ],
      // 201 code points, a C1 control and a line separator, refused as the API refuses them, and
      // a lone surrogate, which has no UTF-8 spelling.
      ...[
        "openai ",
        "open\u0007ai",
        7,
        "😀".repeat(201),
        "open\u0085ai",
        "open\u2028ai",
        "open\ud800ai",
      ].map((id): ChatGPTRefusal => [
        (value) => (value.backend[0].id = id),
        /backend\[0\]\.id must be a string of 1 to 200/,
      ]),
      [(value) => (value.backend[0].type = "installed"), /must be chatgpt/],
      [(value) => (value.backend[0].package = "@example/backend"), /unsupported option package/],
      [
        (value) => (value.backend[0].drivers.service_account = "other-service-accounts"),
        /must match the selected drivers\.service_account\.id/,
      ],
      [
        (value) => value.backend.push(structuredClone(value.backend[0])),
        /Backend IDs must be unique/,
      ],
      [
        (value) => {
          const duplicate = structuredClone(value.backend[0]);
          duplicate.id = "other-openai";
          value.backend.push(duplicate);
        },
        /A Driver cannot belong to multiple Backends/,
      ],
      [
        (value) => (value.drivers.service_account.configuration.backendId = "openai"),
        /unsupported option/,
      ],
    ];
    for (const [mutate, expected] of refusals) {
      const configuration: ChatGPTRefusalInput = createChatGPTInstallation(installation);
      mutate(configuration);
      await assert.rejects(
        loadInstallationConfiguration({
          mode: "production",
          environment: { OCC_CONFIG_PATH: await fixture(t, configuration) },
        }),
        expected,
      );
    }

    // The stated rule's upper edge: 200 characters, interior whitespace allowed.
    const longest = createChatGPTInstallation(installation);
    longest.backend[0] = { ...longest.backend[0], id: `open ${"a".repeat(195)}` };
    const accepted = await loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: await fixture(t, longest) },
    });
    const backend = accepted?.installation.backend[0];
    assert.ok(backend);
    assert.equal(backend.id, longest.backend[0].id);
  });
}

export function registerStartupProcessResolutionCases(
  { boot, fixture, productionServer }: StartupProcessFixtures,
  {
    installation,
    isDevelopmentBrowserOrigin,
    developmentBrowserOriginRule,
  }: {
    installation: () => InstallationInput;
    isDevelopmentBrowserOrigin: (origin: string) => boolean;
    developmentBrowserOriginRule: string;
  },
): void {
  test("development OCC_AUTH_BASE_URL must be a loopback origin or an HTTPS localhost subdomain", async (t) => {
    for (const accepted of [
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "http://localhost:3000",
      "https://console.occ-dev-example.oce.localhost:8443",
    ]) {
      assert.equal(isDevelopmentBrowserOrigin(accepted), true, accepted);
    }
    const refused = [
      "http://x.localhost",
      "https://.localhost",
      "https://a..localhost",
      "http://localhost:3000/auth",
      "http://localhost:3000/",
      "http://user@localhost:3000",
      "https://console.example.com",
      "ftp://127.0.0.1:3000",
      // A bind-all address is not loopback, and "localhost" counts only as the whole last label.
      "http://0.0.0.0:3000",
      "https://console.notlocalhost",
      "https://localhost.example.com",
    ];
    for (const value of refused) {
      assert.equal(isDevelopmentBrowserOrigin(value), false, value);
    }
    assert.match(developmentBrowserOriginRule, /HTTPS localhost subdomain/);
    assert.match(developmentBrowserOriginRule, /no path, query, fragment or user info/);

    // The server refuses each spelling in configuration(), before reading the Installation, so the
    // startup diagnostic names the setting instead of a later generic failure.
    const path = await fixture(t);
    await settled(
      ["http://x.localhost", "https://.localhost", "http://localhost:3000/auth"].map(
        async (authBaseURL) => {
          const server = await boot("apps/controller/src/server.mjs", {
            PATH: process.env.PATH,
            NODE_ENV: "development",
            OCC_CONFIG_PATH: path,
            OCC_HOST: "127.0.0.1",
            OCC_PORT: "8080",
            OCC_AUTH_BASE_URL: authBaseURL,
          });
          assert.equal(server.status, 1, authBaseURL);
          assert.equal(
            startupDiagnostic(server.stderr, "startup-error").code,
            "AUTH_BASE_URL_INVALID",
            authBaseURL,
          );
        },
      ),
    );
  });

  test("production server and worker resolve singleton startup without an Installation ID", async (t) => {
    const path = await fixture(t);
    const shared = productionEnvironment(path);

    const [server, worker] = await settled([
      boot("apps/controller/src/server.mjs", {
        ...shared,
        OCC_HOST: "192.0.2.10",
        OCC_PORT: "8080",
      }),
      boot("apps/controller/src/worker.mjs", shared),
    ]);
    // The actual server gets beyond singleton/Driver startup and fails only at missing session auth.
    assert.equal(server.status, 1);
    assert.equal(startupDiagnostic(server.stderr, "startup-error").code, "AUTH_BASE_URL_INVALID");
    assert.doesNotMatch(server.stderr, /OCC_AUTH_BASE_URL|OCC_AUTH_SECRET|OCC_INSTALLATION_ID/);

    // The real worker likewise reaches PostgreSQL; no test-owned database or driver is substituted.
    assert.equal(worker.status, 1);
    assert.equal(
      startupDiagnostic(worker.stderr, "worker.startup-error").code,
      "PERSISTENCE_UNAVAILABLE",
    );
    assert.doesNotMatch(worker.stderr, /OCC_INSTALLATION_ID|explicit Installation/);
  });

  // An unwritable readiness path left the worker running but never Ready (finding 2311). Both
  // health markers are probed before PostgreSQL; readiness through a sibling file, since its
  // marker must not appear before queue health does. The code names the setting (finding 2327),
  // whether the path is relative, in a missing directory or an existing directory.
  test("worker refuses an unwritable readiness or liveness path before opening PostgreSQL", async (t) => {
    const path = await fixture(t);
    const root = await temporaryDirectory(t, "occ-worker-markers-");
    const directory = toNamespacedPath(root).replaceAll(sep, "/");
    const shared = productionEnvironment(path);
    const occupied = `${directory}/occupied`;
    await mkdir(join(occupied, "entry"), { recursive: true });
    const refusals = (
      [
        ["OCC_WORKER_READINESS_PATH", "WORKER_READINESS_PATH_INVALID"],
        ["OCC_WORKER_LIVENESS_PATH", "WORKER_LIVENESS_PATH_INVALID"],
      ] as const
    ).flatMap(([setting, code]) =>
      ["marker", `${directory}/missing/marker`, occupied].map((marker) => ({
        setting,
        code,
        marker,
      })),
    );
    const ready = `${directory}/ready`;
    const [writable, ...refused] = await settled([
      boot("apps/controller/src/worker.mjs", { ...shared, OCC_WORKER_READINESS_PATH: ready }),
      ...refusals.map(({ setting, marker }) =>
        boot("apps/controller/src/worker.mjs", { ...shared, [setting]: marker }),
      ),
    ]);
    for (const [index, { setting, code, marker }] of refusals.entries()) {
      const worker = refused[index];
      assert.ok(worker, `missing result for ${setting}`);
      assert.equal(worker.status, 1, `${setting}=${marker}`);
      assert.equal(
        startupDiagnostic(worker.stderr, "worker.startup-error").code,
        code,
        `${setting}=${marker}`,
      );
      // The code names the setting; the configured path stays out of the log.
      assert.ok(!worker.stderr.includes(directory), setting);
    }
    // A writable path reaches PostgreSQL, leaving neither the marker nor the probe behind.
    assert.equal(writable.status, 1);
    assert.equal(
      startupDiagnostic(writable.stderr, "worker.startup-error").code,
      "PERSISTENCE_UNAVAILABLE",
    );
    assert.deepEqual((await readdir(directory)).sort(), ["occupied"]);
    assert.deepEqual(await readdir(occupied), ["entry"]);
  });

  test("worker refuses shared readiness and liveness markers before clearing files", async (t) => {
    const shared = productionEnvironment(await fixture(t));
    // The worker requires slash-rooted paths, including when this test runs on Windows.
    const root = await temporaryDirectory(t, "occ-worker-health-");
    const directory = toNamespacedPath(root).replaceAll(sep, "/");
    await mkdir(join(root, "ready"));
    await mkdir(join(root, "live"));
    await symlink(join(root, "ready"), join(root, "alias"), "junction");
    const check = async (ready: string, live: string, expected: string) => {
      const worker = await boot("apps/controller/src/worker.mjs", {
        ...shared,
        OCC_WORKER_READINESS_PATH: `${directory}/${ready}`,
        OCC_WORKER_LIVENESS_PATH: `${directory}/${live}`,
      });
      assert.equal(worker.status, 1);
      assert.equal(startupDiagnostic(worker.stderr, "worker.startup-error").code, expected, live);
      assert.ok(!worker.stderr.includes(directory));
    };
    const refused = "WORKER_LIVENESS_PATH_INVALID";
    const reachedDatabase = "PERSISTENCE_UNAVAILABLE";

    // The liveness write at startup would signal readiness before a healthy queue observation.
    const marker = join(root, "ready", "marker");
    await writeFile(marker, "previous observation");
    for (const live of ["ready/marker", "ready/./marker", "alias/marker"]) {
      await check("ready/marker", live, refused);
      assert.equal(await readFile(marker, "utf8"), "previous observation");
    }

    // Two existing names for one file must survive refusal, even when their siblings differ.
    if (process.platform === "linux") {
      const other = join(root, "live", "other");
      await link(marker, other);
      await check("ready/marker", "live/other", refused);
      assert.equal(await readFile(marker, "utf8"), "previous observation");
      assert.equal(await readFile(other, "utf8"), "previous observation");

      const linked = join(root, "live", "linked");
      await symlink(marker, linked);
      for (const [ready, live] of [
        ["ready/marker", "live/linked"],
        ["live/linked", "ready/marker"],
      ] as const) {
        await check(ready, live, refused);
        assert.equal(await readFile(marker, "utf8"), "previous observation");
        assert.equal(await readFile(linked, "utf8"), "previous observation");
      }
    }

    // Let the filesystem decide whether case alone distinguishes the markers. Cover a stale
    // marker as well as a first boot where neither path exists yet.
    const aliases = existsSync(join(root, "ready", "Marker"));
    for (const name of ["marker", "fresh"]) {
      await check(
        `ready/${name}`,
        `ready/${name.toUpperCase()}`,
        aliases ? refused : reachedDatabase,
      );
      if (aliases) {
        assert.equal(await readFile(marker, "utf8"), "previous observation");
        assert.deepEqual(await readdir(join(root, "ready")), ["marker"]);
      }
    }

    // The same filename in two different directories still reaches PostgreSQL.
    await check("ready/marker", "live/marker", reachedDatabase);
    // Creating the file alone does not prove that startup can write progress data.
    assert.ok(statSync(join(root, "live", "marker")).size > 0);

    // Windows can assign a short name when it creates the long file. Exercise only the
    // relationship the volume actually provides, without creating the short name ourselves.
    const long = "worker-liveness-sample.json";
    const short = "WORKER~1.JSO";
    await check(`ready/${short}`, `live/${long}`, reachedDatabase);
    const existing = join(root, "existing", long);
    const lookup = join(root, "existing", short);
    await mkdir(join(root, "existing"));
    await writeFile(existing, "previous observation");
    let shortContents: string;
    try {
      shortContents = await readFile(lookup, "utf8");
    } catch (error) {
      if (asRecord(error)?.code !== "ENOENT") {
        throw error;
      }
      t.diagnostic(
        "No generated WORKER~1.JSO on this volume; testing the names as distinct files.",
      );
      await check(`existing/${short}`, `existing/${long}`, reachedDatabase);
      return;
    }
    assert.equal(shortContents, "previous observation");
    await check(`existing/${short}`, `existing/${long}`, refused);
    assert.equal(await readFile(existing, "utf8"), "previous observation");

    // A different empty directory rules out reuse of a previously deleted short name.
    const fresh = join(root, "fresh");
    await mkdir(fresh);
    await check(`fresh/${short}`, `fresh/${long}`, refused);
    assert.deepEqual(await readdir(fresh), []);
    t.diagnostic("Verified generated 8.3 alias WORKER~1.JSO on restart and first boot.");
  });

  test("only the actual API process reads ChatGPT admin credentials and backend accounts require PostgreSQL", async (t) => {
    const path = await fixture(t, createChatGPTInstallation(installation));
    const shared = productionEnvironment(path);

    const [server, worker, inMemory] = await settled([
      boot("apps/controller/src/server.mjs", {
        ...shared,
        ...productionServer,
      }),
      boot("apps/controller/src/worker.mjs", shared),
      boot("apps/controller/src/server.mjs", {
        PATH: process.env.PATH,
        NODE_ENV: "development",
        OCC_AUTH_BASE_URL: "https://console.oce.localhost",
        OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.localhost",
        OCC_CONFIG_PATH: path,
        OCC_HOST: "127.0.0.1",
        OCC_PORT: "8080",
      }),
    ]);
    // API startup fails on its missing mounted admin key before opening the configured database.
    assert.equal(server.status, 1);
    assert.equal(
      startupDiagnostic(server.stderr, "startup-error").code,
      "CHATGPT_ADMIN_KEY_UNAVAILABLE",
    );
    assert.doesNotMatch(server.stderr, /ChatGPT admin-key Secret is unavailable/);

    // The same configured worker cannot read that mount and fails only when PostgreSQL is unavailable.
    assert.equal(worker.status, 1);
    assert.equal(
      startupDiagnostic(worker.stderr, "worker.startup-error").code,
      "PERSISTENCE_UNAVAILABLE",
    );
    assert.doesNotMatch(worker.stderr, /ChatGPT|admin-key|ServiceAccount Driver/);

    // Driver-private backend bindings cannot silently fall back to ephemeral in-memory persistence.
    assert.equal(inMemory.status, 1);
    assert.equal(
      startupDiagnostic(inMemory.stderr, "startup-error").code,
      "SERVICE_ACCOUNT_REQUIRES_POSTGRES",
    );
    assert.doesNotMatch(
      inMemory.stderr,
      /ServiceAccounts require PostgreSQL persistence|ChatGPT admin-key Secret/,
    );
  });
}

export function registerStartupDriverResolutionCases(
  { boot, fixture, productionServer }: StartupProcessFixtures,
  {
    installation,
    credentialProxyInstallation,
    repositoryInstallation,
  }: {
    installation: InstallationFactory;
    credentialProxyInstallation: typeof createCredentialProxyInstallationConfiguration;
    repositoryInstallation: RepositoryFixture;
  },
): void {
  test("API startup closes its installed registration when composition cannot start", async (t) => {
    const id = "api-startup-delivery-fixture";
    const { directory } = await installedDriverPackage(t, id, "protected-execution-driver", [
      "delivery-only",
    ]);
    // startApi discovers installed packages next to its source. Give it an isolated
    // controller manifest so this exercises real startup without editing the checkout.
    const controller = new URL("../../apps/controller/", import.meta.url);
    const owner = join(directory, "apps", "controller");
    await mkdir(owner, { recursive: true });
    await mkdir(join(directory, "deploy"));
    await writeFile(
      join(owner, "package.json"),
      JSON.stringify({ type: "module", dependencies: { [id]: "1.0.0" } }),
    );
    await rename(join(directory, "node_modules"), join(owner, "node_modules"));
    await symlink(new URL("node_modules", controller), join(directory, "node_modules"), "dir");
    await symlink(new URL("plugins", controller), join(owner, "plugins"), "dir");
    await symlink(new URL("../../packages", import.meta.url), join(directory, "packages"), "dir");
    await symlink(
      new URL("../../deploy/presets", import.meta.url),
      join(directory, "deploy", "presets"),
      "dir",
    );
    await cp(new URL("src", controller), join(owner, "src"), { recursive: true });
    const { startApi } = (await import(
      join(owner, "src", "api-startup.ts")
    )) as typeof import("../../apps/controller/src/api-startup.ts");
    const { observations } = (await import(
      join(owner, "node_modules", id, "delivery-only.mjs")
    )) as typeof import("../fixtures/driver-packages/protected-execution-driver/delivery-only.ts");

    const base = installation();
    const drivers = {
      ...base.drivers,
      sandbox: { id, package: id, configuration: {} },
      credential_proxy: { id, implementation: `${id}@1.0.0` },
      token_service: { id: "occ", configuration: {} },
    };
    await t.test("missing ServiceAccount admin key", async (t) => {
      const chatgpt = createChatGPTInstallation(installation);
      const backend = chatgpt.backend[0];
      const path = await fixture(t, {
        ...base,
        backend: [
          {
            ...backend,
            configuration: {
              ...backend.configuration,
              apiKeyPath: join(directory, "missing-admin-key"),
            },
          },
        ],
        drivers: { ...drivers, service_account: chatgpt.drivers.service_account },
      });
      await assert.rejects(startApi({ ...productionEnvironment(path), ...productionServer }), {
        message: "The configured ChatGPT admin-key Secret is unavailable.",
      });
      assert.equal(observations.closed, 1, "startup must close the installed Driver exactly once");
    });

    await t.test("database pool refusal with failing Driver cleanup", async (t) => {
      setEnvironment(t, { OCC_DATABASE_AUTH: "unsupported" });
      observations.failClose = true;
      const previousCloses = observations.closed;
      const path = await fixture(t, { ...base, drivers });
      await assert.rejects(startApi({ ...productionEnvironment(path), ...productionServer }), {
        message: "Unsupported OCC_DATABASE_AUTH mode.",
      });
      assert.equal(
        observations.closed,
        previousCloses + 1,
        "startup must attempt cleanup and preserve the pool error",
      );
    });
  });

  test("OpenShell custody only enables native delivery with an explicit Sandbox and Proxy", async (t) => {
    const base = installation();
    const paired = credentialProxyInstallation();
    const { sandbox, credential_proxy: proxy } = paired.drivers;
    const custody = { secret: undefined, token_service: { id: "openshell", configuration: {} } };
    const members = { token_service: custody.token_service.id };
    const load = async (
      backendDrivers: Record<string, string>,
      drivers: Record<string, unknown> = custody,
    ) =>
      loadInstallationConfiguration({
        mode: "production",
        environment: {
          OCC_CONFIG_PATH: await fixture(t, {
            ...base,
            drivers: {
              ...base.drivers,
              ...(drivers.sandbox === undefined ? {} : { compute: paired.drivers.compute }),
              ...drivers,
            },
            backend: [{ ...paired.backend[0], drivers: backendDrivers }],
          }),
        },
      });

    const standalone = await load(members);
    assert.ok(standalone?.openShellTokenServiceBackend);
    assert.equal(standalone.installation.drivers.secret, undefined);
    assert.equal(standalone.secretDriver, undefined);
    assert.equal(standalone.sandboxDriver, undefined);
    assert.equal(standalone.credentialDeliveryRegistration, undefined);
    assert.equal(standalone.openShellTokenServiceBackend.client.hasOperatorTls, false);

    // The Sandbox owns the Workspace regardless of whether delivery is selected.
    const shared = { ...members, sandbox: sandbox.id };
    const withSandbox = await load(shared, { ...custody, sandbox });
    assert.ok(withSandbox?.openShellTokenServiceBackend);
    assert.equal(withSandbox.sandboxDriver?.id, sandbox.id);
    assert.equal(withSandbox.credentialDeliveryRegistration, undefined);

    const withProxy = await load(shared, {
      ...custody,
      sandbox,
      credential_proxy: { ...proxy, id: "openshell-proxy" },
    });
    assert.equal(withProxy?.credentialDeliveryRegistration?.ref.id, "openshell-proxy");
    for (const runtime of [withSandbox, withProxy]) {
      assert.ok(runtime?.sandboxDriver);
      assert.equal(runtime.secretDriver, undefined);
      const bindings = runtime.namespaceLifecycleBindings;
      assert.equal(bindings?.length, 1);
      assert.equal(bindings[0]?.owner, runtime.sandboxDriver);
    }

    await assert.rejects(
      load(members, { ...custody, credential_proxy: proxy }),
      /requires drivers\.sandbox/,
    );
    await assert.rejects(load({}), /sandbox or token_service/);
    await assert.rejects(load(members, {}), /token_service member/);
    await assert.rejects(
      load({ ...members, sandbox: "unselected" }),
      /drivers\.sandbox must match/,
    );
  });

  test("production startup selects only an explicit compatible Credential Proxy", async (t) => {
    const base = credentialProxyInstallation();
    const { credential_proxy: proxy, ...withoutProxy } = base.drivers;
    const load = async (drivers: Readonly<Record<string, unknown>>) =>
      loadInstallationConfiguration({
        mode: "production",
        environment: { OCC_CONFIG_PATH: await fixture(t, { ...base, drivers }) },
      });

    // Sandbox and OCC TokenService can run without selecting credential delivery.
    const sandboxOnly = await load(withoutProxy);
    assert.equal(sandboxOnly?.sandboxDriver?.id, base.drivers.sandbox.id);
    assert.equal(sandboxOnly?.credentialDeliveryRegistration, undefined);

    const distinct = await load({
      ...withoutProxy,
      credential_proxy: { ...proxy, id: "openshell-proxy" },
    });
    assert.ok(distinct);
    assert.equal(distinct.sandboxDriver?.id, base.drivers.sandbox.id);
    assert.deepEqual(distinct.credentialDeliveryRegistration?.capabilities, ["credential_proxy"]);
    assert.equal(
      distinct.credentialDeliveryRegistration?.require("credential_proxy").id,
      "openshell-proxy",
    );

    // A valid implementation name is incompatible with this configured Sandbox.
    await assert.rejects(
      load({
        ...withoutProxy,
        credential_proxy: { id: "strands-box-sandbox", implementation: "strands-box" },
      }),
      /Native credential delivery requires the selected OpenShell Sandbox/,
    );
  });

  test("OpenShell native delivery uses the paired Sandbox and authenticated Gateway", async (t) => {
    const registry = {
      version: 1,
      backendId: "github",
      providerInstanceId: "github-com",
      appId: "12345",
      githubInstallationId: "67890",
      maximumDurationSeconds: 900,
      repositories: [
        {
          repositoryRef: "project",
          repository: "example/project",
          repositoryId: "123",
          namespaces: [
            {
              namespaceId: "ns_repository",
              profiles: ["github-repository"],
              nativeGit: "v1",
              permissions: { contents: "read", metadata: "read" },
            },
          ],
        },
      ],
    };
    const registryPath = await fixture(t, { ...registry, repositories: [] });
    await chmod(registryPath, 0o600);
    const base = credentialProxyInstallation();
    const { sandbox } = base.drivers;
    const directory = "/etc/openclaw/openshell-operator";
    const operatorTls = {
      certificatePath: `${directory}/tls.crt`,
      privateKeyPath: `${directory}/tls.key`,
    };
    const gateway = {
      ...base.backend[0],
      configuration: {
        ...base.backend[0].configuration,
        operatorTls,
      },
      drivers: { sandbox: sandbox.id, token_service: "openshell" },
    };
    const github = {
      id: "github",
      type: "github",
      configuration: { registryPath },
      drivers: { repo: "repository-credentials" },
    };
    const installation = {
      occ: base.occ,
      drivers: {
        ...base.drivers,
        token_service: { id: "openshell", configuration: {} },
      },
      backend: [gateway, github],
      repository: { id: github.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
      repositoryNetworkPolicyCeiling: [{ repository: "project", access: "read" }],
    };
    const path = await fixture(t, { ...installation, repositoryNetworkPolicyCeiling: undefined });
    const load = (mode: "development" | "production") =>
      loadInstallationConfiguration({ mode, environment: { OCC_CONFIG_PATH: path } });

    // A configured App can accept a key before any repository is available to the Namespace.
    const empty = await load("production");
    assert.equal(empty?.repositoryRegistry?.githubInstallationId, "67890");
    assert.deepEqual(
      await empty?.repositoryAdmission?.policy.listOptions({ namespaceId: "ns_repository" }),
      { options: [] },
    );

    await writeFile(path, JSON.stringify(installation));
    const nameOnly = registry.repositories.map((entry) => ({ ...entry, repositoryId: undefined }));
    await writeFile(registryPath, JSON.stringify({ ...registry, repositories: nameOnly }));
    await assert.rejects(load("production"), /numeric repositoryId/);

    await writeFile(registryPath, JSON.stringify(registry));
    for (const mode of ["development", "production"] as const) {
      const loaded = await load(mode);
      assert.equal(loaded?.repositoryRegistry?.repositories[0]?.repositoryId, "123");
      assert.equal(loaded?.repositoryRegistry?.repositories[0]?.repository, "example/project");
      assert.ok(loaded?.openShellTokenServiceBackend?.client.hasOperatorCredentials);
      const delivery = loaded.credentialDeliveryRegistration;
      assert.ok(delivery);
      assert.equal(delivery.require("sandbox"), loaded.sandboxDriver);
      const proxy = delivery.require("credential_proxy");
      assert.ok(proxy instanceof OpenShellCredentialProxyDriver && proxy.nativeSourceOwner);
    }

    const withMount = (mount: string, mounted?: string) =>
      loadInstallationConfiguration({
        mode: "production",
        environment: {
          OCC_CONFIG_PATH: path,
          OCC_CHART_OPENSHELL_OPERATOR_DIR: mount,
          OCC_CHART_OPENSHELL_OPERATOR_MOUNTED: mounted,
        },
      });
    const worker = await withMount(directory);
    assert.ok(worker?.openShellTokenServiceBackend?.client.hasOperatorCredentials);
    // A Worker-only mount must preserve the registered pair across API and Worker
    // while preventing the API from retrieving values or offering confidential Clients.
    const api = await withMount(directory, "false");
    assert.deepEqual(
      api?.credentialDeliveryRegistration?.ref,
      worker.credentialDeliveryRegistration?.ref,
    );
    const local = api?.openShellTokenServiceBackend?.client;
    assert.ok(local?.hasOperatorTls);
    assert.equal(local.hasOperatorCredentials, false);
    assert.throws(() => local.credentialClientForNamespace("tenant"), /operator.*mounted/);
    await assert.rejects(withMount(directory, "invalid"), /OPENSHELL_OPERATOR_MOUNTED/);
    await assert.rejects(withMount(""), /operatorSecretName and OpenShell operatorTls together/);
    // Kubernetes projects the same operator key under ..data during Secret rotation.
    const shared = {
      ...gateway,
      configuration: {
        ...gateway.configuration,
        auth: {
          mode: "mtls",
          certificatePath: `${directory}/..data/tls.crt`,
          privateKeyPath: `${directory}/..data/tls.key`,
        },
      },
    };
    await writeFile(path, JSON.stringify({ ...installation, backend: [shared, github] }));
    await assert.rejects(withMount(directory), /separate key for management/);

    const loadWithGateway = async (candidate: OpenShellBackendDefinition) => {
      await writeFile(path, JSON.stringify({ ...installation, backend: [candidate, github] }));
      return load("production");
    };
    // The same Backend ID can name another Gateway after a configuration change.
    // Refuse to bind the old Proxy to that Gateway before trying to open its store.
    const other = await loadWithGateway({
      ...gateway,
      configuration: { ...gateway.configuration, endpoint: "https://127.0.0.1:1" },
    });
    assert.ok(other?.openShellTokenServiceBackend);
    const state = new InMemoryPlatformState();
    const controller = new OpenClawController(
      { id: "ins_native", name: "Native delivery", createdAt: new Date().toISOString() },
      { state },
    );
    await assert.rejects(
      installTokenServiceDriver(
        controller,
        { ...worker, openShellTokenServiceBackend: other.openShellTokenServiceBackend },
        state,
      ),
      /Sandbox and Proxy on the same Backend/,
    );
    await assert.rejects(
      loadWithGateway({ ...gateway, drivers: { sandbox: sandbox.id } }),
      /token_service member must match/,
    );
    await assert.rejects(
      loadWithGateway({ ...gateway, drivers: { token_service: "openshell" } }),
      /drivers\.sandbox must match/,
    );
    await assert.rejects(
      loadWithGateway({
        ...gateway,
        configuration: {
          endpoint: "http://openshell.example.test:8080",
          insecureTransport: "network-policy",
        },
      }),
      /fixed authenticated TLS Gateway/,
    );
    await assert.rejects(
      loadWithGateway({
        ...gateway,
        configuration: {
          scheme: "https",
          serviceName: "openshell-gateway",
          auth: gateway.configuration.auth,
        },
      }),
      /fixed authenticated TLS Gateway/,
    );
  });

  test("production Kubernetes Compute refuses disabled ServicePrincipal credentials unless a Sandbox is selected", async (t) => {
    // Finding 1753: #1400 dropped this production guard for every install, not only
    // Sandbox-backed ones, so a hand-written Installation could run Agents without it.
    const disabled = (configuration: MutableComputeInstallation): MutableComputeInstallation => {
      configuration.drivers.compute.configuration.servicePrincipalCredentials = {
        mode: "disabled",
      };
      return configuration;
    };
    const details: ErrorDetail[] = [
      {
        path: "/drivers/compute/configuration/servicePrincipalCredentials/mode",
        code: "INVALID_VALUE",
        message:
          "drivers.compute.configuration.servicePrincipalCredentials.mode must be projectedServiceAccountToken in production unless a Sandbox Driver is selected.",
      },
    ];
    const load = async (
      mode: "development" | "production",
      configuration: MutableComputeInstallation,
    ) =>
      loadInstallationConfiguration({
        mode,
        environment: { OCC_CONFIG_PATH: await fixture(t, configuration) },
      });
    await assert.rejects(load("production", disabled(installation())), (error: unknown) => {
      assert.equal(
        formatStartupConfigurationFailure(error),
        `DRIVER_CONFIGURATION_INVALID: ${JSON.stringify(details)}`,
      );
      return true;
    });
    // Development, projected credentials, and a Sandbox-backed production install still load.
    for (const [mode, configuration] of [
      ["development", disabled(installation())],
      ["production", installation()],
      ["production", disabled(credentialProxyInstallation())],
    ] as const) {
      const loaded = await load(mode, configuration);
      assert.equal(loaded?.installation.occ.cluster, "production-west");
    }
    // API and worker startup logs carry the same field refusal.
    const shared = productionEnvironment(await fixture(t, disabled(installation())));
    const [server, worker] = await settled([
      boot("apps/controller/src/server.mjs", { ...shared, ...productionServer }),
      boot("apps/controller/src/worker.mjs", shared),
    ]);
    assertDriverRefusal(server, worker, details);
  });

  test("a leftover repository broker peer names its field in API and worker startup logs", async (t) => {
    // Finding 2226: the refusal was a plain Error, so API and worker logged only STARTUP_FAILED
    // and WORKER_STARTUP_FAILED, and only the upgrade check printed which field to remove.
    // installation-change-preflight.test.mjs checks the upgrade check's line.
    const { configuration } = await repositoryInstallation(t);
    delete configuration.repository;
    delete configuration.backend;
    const shared = productionEnvironment(await fixture(t, configuration));
    const details: ErrorDetail[] = [
      {
        path: "/drivers/compute/configuration/network/repositoryCredentials",
        code: "INVALID_VALUE",
        message:
          "drivers.compute.configuration.network.repositoryCredentials requires repository.nativeSender; remove it for other delivery modes.",
      },
    ];
    const [server, worker] = await settled([
      boot("apps/controller/src/server.mjs", { ...shared, ...productionServer }),
      boot("apps/controller/src/worker.mjs", shared),
    ]);
    assertDriverRefusal(server, worker, details);
  });
}

export async function prepareRepositoryFiles(
  directory: string,
  certificatePath: string,
  publicCa: Uint8Array,
) {
  await chmod(certificatePath, 0o644);
  const writableCaPath = join(directory, "writable-ca.crt");
  await writeFile(writableCaPath, publicCa);
  await chmod(writableCaPath, 0o666);
  const registry = {
    version: 1,
    backendId: "github-primary",
    providerInstanceId: "github-com",
    appId: "12345",
    githubInstallationId: "67890",
    maximumDurationSeconds: 3600,
    repositories: [
      {
        repositoryRef: "application",
        repositoryId: "34567",
        repository: "example/application",
        namespaces: [{ namespaceId: "ns_repository", profiles: ["git-read", "git-write"] }],
      },
    ],
  } satisfies GitHubRepositoryRegistry;
  const registrySource = join(directory, "registry-generation.json");
  await writeFile(registrySource, JSON.stringify(registry), { mode: 0o644 });
  const registryPath = join(directory, "registry.json");
  // Kubernetes ConfigMap/public-CA projection uses symlinks; these nonsecret
  // inputs must not inherit the service's stricter private-file loader.
  await symlink(registrySource, registryPath);
  const publicCaPath = join(directory, "ca.crt");
  await symlink(certificatePath, publicCaPath);
  return { writableCaPath, registry, registrySource, registryPath, publicCaPath };
}

export async function checkRepositoryResolution(
  t: TestContext,
  {
    policy,
    workerPolicy,
    configuration,
    registry,
    registrySource,
    path,
  }: {
    policy: Pick<GitHubRepositoryPolicy, "resolveBindings">;
    workerPolicy: Pick<GitHubRepositoryPolicy, "resolveBindings">;
    configuration: RepositoryStartupInput;
    registry: GitHubRepositoryRegistry;
    registrySource: string;
    path: string;
  },
  {
    boot,
    fixture,
    productionServer,
    chatgptInstallation,
  }: StartupProcessFixtures & {
    chatgptInstallation: () => ChatGPTStartupInput;
  },
): Promise<void> {
  const selection = { namespaceId: "ns_repository", bindings: [{ repositoryRef: "application" }] };
  const resolved = policy.resolveBindings(selection);
  assert.deepEqual(workerPolicy.resolveBindings(selection), resolved);
  const binding = resolved.bindings[0];
  assert.ok(binding);
  assert.equal(binding.profile, "git-write");
  assert.equal(binding.grant.repositoryId, "34567");
  assert.equal(resolved.sessionDurationSeconds, 600);
  assert.throws(
    () => policy.resolveBindings({ ...selection, namespaceId: "ns_other" }),
    /permitted/,
  );
  const chatgpt = chatgptInstallation();
  const combined: CombinedRepositoryInput = structuredClone(configuration);
  combined.backend.push(...chatgpt.backend);
  combined.drivers.service_account = chatgpt.drivers.service_account;
  const combinedDrivers = await loadInstallationConfiguration({
    mode: "production",
    environment: { OCC_CONFIG_PATH: await fixture(t, combined) },
  });
  assert.ok(combinedDrivers);
  assert.deepEqual(
    combinedDrivers.installation.backend.map((backend) => backend.type),
    ["github", "chatgpt"],
  );
  // Repository bindings store a GitHub Backend ID under a 200 UTF-16 code unit bound, so
  // 101 emoji (101 characters, 202 units) is refused for a GitHub Backend only.
  const astral = structuredClone(configuration);
  astral.backend[0].id = "😀".repeat(101);
  await assert.rejects(
    loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: await fixture(t, astral) },
    }),
    /backend\[0\]\.id must fit in 200 UTF-16 code units for a GitHub Backend, because/,
  );
  // 100 emoji is exactly 200 units, so it fits; its registry names the same Backend ID.
  astral.backend[0].id = "😀".repeat(100);
  astral.backend[0].configuration.registryPath = join(dirname(registrySource), "astral.json");
  await writeFile(
    astral.backend[0].configuration.registryPath,
    JSON.stringify({ ...registry, backendId: astral.backend[0].id }),
    { mode: 0o644 },
  );
  const fits = await loadInstallationConfiguration({
    mode: "production",
    environment: { OCC_CONFIG_PATH: await fixture(t, astral) },
  });
  const fittedBackend = fits?.installation.backend[0];
  assert.ok(fittedBackend);
  assert.equal(fittedBackend.id, astral.backend[0].id);

  // The actual API reaches its ordinary database dependency while the configured
  // Unix directory is absent. No private service inputs are supplied to it.
  const server = await boot("apps/controller/src/server.mjs", {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    OCC_CONFIG_PATH: path,
    OCC_DATABASE_URL: "postgresql://127.0.0.1:1/occ",
    ...productionServer,
  });
  assert.equal(server.status, 1);
  assert.equal(startupDiagnostic(server.stderr, "startup-error").code, "PERSISTENCE_UNAVAILABLE");
}

export async function checkNativeRepositoryStartup(
  t: TestContext,
  { boot, fixture, productionServer }: StartupProcessFixtures,
  repositoryInstallation: RepositoryFixture,
): Promise<void> {
  // Finding 2227: like finding 2226, the refusal was a plain Error, so API and worker logged
  // only STARTUP_FAILED and WORKER_STARTUP_FAILED.
  const field = "/drivers/compute/configuration/network/repositoryCredentials";
  const { configuration } = await repositoryInstallation(t);
  const missing = structuredClone(configuration);
  delete missing.drivers.compute.configuration.network.repositoryCredentials;
  // Ports on both sides of 8443; neither appears inside "8443", so the echo check means something.
  const misplaced = (port: number) => {
    const value = structuredClone(configuration);
    const peer = asRecord(value.drivers.compute.configuration.network.repositoryCredentials);
    assert.ok(peer && typeof peer.port === "number");
    peer.port = port;
    return value;
  };
  for (const [mutated, expected] of [
    [missing, [field, "REQUIRED"]],
    [misplaced(8444), [`${field}/port`, "INVALID_VALUE"]],
    [misplaced(8442), [`${field}/port`, "INVALID_VALUE"]],
  ] as const) {
    await assert.rejects(
      loadInstallationConfiguration({
        mode: "production",
        environment: { OCC_CONFIG_PATH: await fixture(t, mutated) },
      }),
      (error: unknown) => {
        // What the startup log and the upgrade check print, after the log filter.
        const failure = formatStartupConfigurationFailure(error);
        const prefix = "DRIVER_CONFIGURATION_INVALID: ";
        assert.ok(failure && failure.startsWith(prefix), String(error));
        const details: unknown = JSON.parse(failure.slice(prefix.length));
        assert.ok(Array.isArray(details));
        assert.deepEqual(
          details.map((detail: unknown) => {
            const field = asRecord(detail);
            assert.ok(field && typeof field.path === "string" && typeof field.code === "string");
            return [field.path, field.code];
          }),
          [expected],
          failure,
        );
        assert.ok(!failure.includes("8444") && !failure.includes("8442"), failure);
        return true;
      },
    );
  }
  const shared = productionEnvironment(await fixture(t, missing));
  const [server, worker] = await settled([
    boot("apps/controller/src/server.mjs", { ...shared, ...productionServer }),
    boot("apps/controller/src/worker.mjs", shared),
  ]);
  assertDriverRefusal(server, worker, [
    {
      path: field,
      code: "REQUIRED",
      message:
        "repository.nativeSender requires drivers.compute.configuration.network.repositoryCredentials, the Kubernetes repository service peer.",
    },
  ]);
}

export async function checkCountedQuotaStartup(
  t: TestContext,
  { boot, fixture, productionServer }: StartupProcessFixtures,
  installation: InstallationFactory,
): Promise<void> {
  const quotas: readonly [Record<string, string>, string][] = [
    [{ pods: "1.5" }, "DRIVER_CONFIGURATION_INVALID"],
    [{ "services.nodeports": "1.5" }, "DRIVER_CONFIGURATION_INVALID"],
    [{ "count/deployments.apps": "1500m" }, "DRIVER_CONFIGURATION_INVALID"],
    [{ pods: "1000m", "requests.cpu": "500m" }, "PERSISTENCE_UNAVAILABLE"],
  ];
  for (const [quota, expectedCode] of quotas) {
    const configuration: MutableComputeInstallation = installation();
    configuration.drivers.compute.configuration.resources.namespace.quota = quota;
    const path = await fixture(t, configuration);
    for (const [script, event] of [
      ["server", "startup-error"],
      ["worker", "worker.startup-error"],
    ] as const) {
      const result = await boot(`apps/controller/src/${script}.mjs`, {
        ...productionEnvironment(path),
        ...productionServer,
      });
      assert.equal(result.status, 1, result.stderr);
      const diagnostic = startupDiagnostic(result.stderr, event);
      assert.equal(diagnostic.code, expectedCode, result.stderr);
      if (expectedCode === "DRIVER_CONFIGURATION_INVALID") {
        assert.deepEqual(diagnostic.details, [
          {
            path: "/resources/namespace/quota",
            code: "INVALID_FORMAT",
            message: `Namespace quota resource ${Object.keys(quota)[0]} must satisfy Kubernetes integer precision; use a whole count such as 4.`,
          },
        ]);
      }
    }
  }
}
