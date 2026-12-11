import assert from "node:assert/strict";
import { mkdir, open, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test from "node:test";

import { browserEnvironment, composeConfiguration } from "../helpers/compose.ts";
import {
  composeInvocations,
  composeOptions,
  matchingInstallationId,
  readJsonLines,
  runCommand,
  runDevDown,
  runDevUp,
} from "../helpers/dev-up-commands.ts";
import {
  createFixture,
  customRuntimeOverride,
  defaultRuntimeImage,
  perImageOverride,
  prepareLifecycleCommands,
  publicControllerOverride,
  serviceKey,
} from "../helpers/dev-up.ts";

type RecordedInvocation = { args: string[] };
type EngineInvocation = RecordedInvocation & { env: Record<string, string> };
type LifecycleInvocation = RecordedInvocation & { command: string };
type RuntimeSource = {
  commit: string;
  sourceArchiveSha256: string;
  buildTimestamp: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRuntimeSource(value: unknown): value is RuntimeSource {
  return (
    isRecord(value) &&
    typeof value.commit === "string" &&
    typeof value.sourceArchiveSha256 === "string" &&
    typeof value.buildTimestamp === "string"
  );
}

async function readRuntimeSource(path: string | URL): Promise<RuntimeSource> {
  const source: unknown = JSON.parse(await readFile(path, "utf8"));
  assert.ok(isRuntimeSource(source), "expected the runtime source identity");
  return source;
}

async function readRecordedInvocations(
  path: string,
): Promise<Array<RecordedInvocation & Record<string, unknown>>> {
  const rows = await readJsonLines(path);
  return rows.map((row) => {
    assert.ok(isRecord(row), `expected a recorded invocation in ${path}`);
    const args: unknown = row.args;
    assert.ok(
      Array.isArray(args) && args.every((argument: unknown) => typeof argument === "string"),
      `expected command arguments in ${path}`,
    );
    return { ...row, args };
  });
}

async function readEngineInvocations(path: string): Promise<EngineInvocation[]> {
  return (await readRecordedInvocations(path)).map((row) => {
    assert.ok(isRecord(row.env), `expected an engine environment in ${path}`);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(row.env)) {
      assert.ok(typeof value === "string", `expected a recorded value for ${name} in ${path}`);
      env[name] = value;
    }
    return { args: row.args, env };
  });
}

async function readLifecycleInvocations(path: string | undefined): Promise<LifecycleInvocation[]> {
  assert.ok(path, "expected a lifecycle log path");
  return (await readRecordedInvocations(path)).map((row) => {
    assert.ok(typeof row.command === "string", `expected a command in ${path}`);
    return { args: row.args, command: row.command };
  });
}

// Runtime image selection and Compose preflight

test("dev-up builds the default runtime only when real Compose leaves runtime images unselected", async (t) => {
  const fixture = await createFixture(t);
  const keyDirectory = join(fixture.directory, "private key directory");
  await mkdir(keyDirectory, { mode: 0o700 });
  const keyOutput = join(keyDirectory, "service-key.json");
  const options = composeOptions(fixture);

  const result = await runDevUp(["--key-output", keyOutput, "--", ...options], fixture.env);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);
  assert.ok(
    result.stdout.includes(
      `OCC_DEVELOPMENT_COMPUTE_DRIVER=docker OCC_DEVELOPMENT_CONTAINER_ENGINE=docker ${fixture.occCli} dev down`,
    ),
    result.stdout,
  );
  assert.ok(result.stdout.includes("API URL: http://127.0.0.1:3000"));
  // The ready text names the profile, which cannot deploy Agents (finding 3165).
  assert.ok(
    result.stdout.includes(
      "Control plane: Compose\nCompute Driver: Docker (control-plane preview; it cannot deploy Agents)",
    ),
    result.stdout,
  );
  assert.ok(result.stdout.includes(`Installation ID: ${matchingInstallationId}`));
  assert.ok(result.stdout.includes(`Service key file: ${keyOutput}`));
  assert.ok(
    result.stdout.includes(
      `Check API access again:\n  env OCC_URL=http://127.0.0.1:3000 OCC_SERVICE_KEY_FILE=${keyOutput.replaceAll(" ", "\\ ")} ${fixture.occCli} installation get`,
    ),
    result.stdout,
  );
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));

  const output = await open(keyOutput, "r");
  let keyDocument: string;
  try {
    const outputMode = (await output.stat()).mode & 0o777;
    assert.equal(outputMode & 0o077, 0);
    keyDocument = await output.readFile("utf8");
  } finally {
    await output.close();
  }

  const dockerLogs = await readEngineInvocations(fixture.dockerLog);
  const config = dockerLogs.find(
    (entry) => entry.args.includes("config") && entry.env.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE,
  );
  assert.ok(config);
  const passwordPath = config.env.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE;
  const keyPath = config.env.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE;
  assert.ok(passwordPath && keyPath);
  const password = await readFile(passwordPath, "utf8");
  const key = await readFile(keyPath, "utf8");
  assert.equal(password, "openclaw-development-password");
  assert.match(key, /^occ_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(JSON.parse(keyDocument), { data: { key } });
  for (const path of [
    passwordPath,
    keyPath,
    join(keyPath, "..", "mount-browser-tls.crt"),
    join(keyPath, "..", "mount-browser-tls.key"),
  ]) {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  assert.ok(
    dockerLogs.some(
      (entry) =>
        entry.args[0] === "run" &&
        entry.args.includes("CHOWN") &&
        entry.args.includes("mount-browser-tls.crt") &&
        entry.args.includes("mount-browser-tls.key"),
    ),
    "browser-proxy TLS mount copies must receive non-root container ownership",
  );
  const [browserDirectory] = (await readdir(fixture.directory)).filter((name) =>
    name.startsWith("occ-docker-"),
  );
  assert.ok(browserDirectory, "expected a persistent browser TLS directory");
  assert.ok(
    result.stdout.includes(
      `Browser CA certificate: ${join(fixture.directory, browserDirectory, "browser-ca.crt")}`,
    ),
    result.stdout,
  );
  for (const name of ["browser-ca.crt", "browser-tls.crt", "browser-tls.key"]) {
    assert.equal((await stat(join(fixture.directory, browserDirectory, name))).mode & 0o777, 0o600);
  }
  assert.equal((await stat(join(keyPath, ".."))).mode & 0o777, 0o700);
  assert.ok(!(result.stdout + result.stderr + JSON.stringify(dockerLogs)).includes(key));
  assert.ok(!(result.stdout + result.stderr + JSON.stringify(dockerLogs)).includes(password));
  assert.equal(
    dockerLogs.some((entry) => entry.args.includes("cp")),
    false,
  );
  assert.ok(
    dockerLogs.some((entry) => entry.args.join(" ") === `image inspect ${defaultRuntimeImage}`),
  );
  const source = await readRuntimeSource(
    new URL("../../deploy/runtime/openclaw-source.json", import.meta.url),
  );
  const runtimeBuild = dockerLogs.find((entry) => entry.args[0] === "build");
  // A missing runtime tag means a first build, which runs with no build cache.
  assert.match(
    result.stderr,
    /dev-up: Building the runtime image\. With no build cache, this can take several minutes; later builds reuse the cache\./,
  );
  assert.deepEqual(runtimeBuild?.args, [
    "build",
    "-f",
    "deploy/runtime/Dockerfile",
    "--build-arg",
    `OPENCLAW_COMMIT=${source.commit}`,
    "--build-arg",
    `OPENCLAW_SOURCE_SHA256=${source.sourceArchiveSha256}`,
    "--build-arg",
    `OPENCLAW_BUILD_TIMESTAMP=${source.buildTimestamp}`,
    "--tag",
    defaultRuntimeImage,
    ".",
  ]);
  assert.ok(
    dockerLogs.some(
      (entry) =>
        entry.args[0] === "compose" &&
        entry.args.includes("config") &&
        entry.args.includes("--format") &&
        entry.args.includes("json"),
    ),
  );
  assert.ok(
    dockerLogs.some(
      (entry) =>
        entry.args[0] === "compose" &&
        entry.args.includes("up") &&
        entry.args.includes("--build") &&
        entry.args.includes("-d") &&
        entry.env.OCC_DOCKER_RUNTIME_IMAGE === defaultRuntimeImage,
    ),
  );
  assert.ok(
    dockerLogs.some(
      (entry) =>
        entry.args[0] === "compose" &&
        entry.args.includes("exec") &&
        entry.args.includes("worker") &&
        entry.args.includes("scripts/production-healthcheck.ts") &&
        entry.args.at(-1) === "ready",
    ),
  );
  for (const invocation of composeInvocations(dockerLogs)) {
    assert.deepEqual(invocation.args.slice(1, 1 + options.length), options);
  }

  // The CLI's client behavior is covered against the real Fastify API in
  // service-api-keys.test.ts; this fixture isolates dev-up's CLI invocation.
  const occLogs = await readRecordedInvocations(fixture.occLog);
  assert.deepEqual(occLogs, [{ args: ["installation", "get", "--output", "json"] }]);
  assert.doesNotMatch(JSON.stringify(occLogs), new RegExp(serviceKey));

  await t.test("forwards a validated OCC_DEVELOPMENT_BUILD_CA_FILE to runtime build", async (t) => {
    const caFile = join(fixture.directory, browserDirectory, "browser-ca.crt");
    const withCa = await createFixture(t);
    const caResult = await runDevUp(
      ["--key-output", join(withCa.directory, "ca-key.json"), "--", ...composeOptions(withCa)],
      { ...withCa.env, OCC_DEVELOPMENT_BUILD_CA_FILE: caFile },
    );
    assert.equal(caResult.status, 0, caResult.stderr);
    const caBuild = (await readEngineInvocations(withCa.dockerLog)).find(
      (entry) => entry.args[0] === "build",
    );
    assert.deepEqual(caBuild?.args, [
      "build",
      "-f",
      "deploy/runtime/Dockerfile",
      "--build-arg",
      `OPENCLAW_COMMIT=${source.commit}`,
      "--build-arg",
      `OPENCLAW_SOURCE_SHA256=${source.sourceArchiveSha256}`,
      "--build-arg",
      `OPENCLAW_BUILD_TIMESTAMP=${source.buildTimestamp}`,
      "--secret",
      `id=build-ca,src=${caFile}`,
      "--tag",
      defaultRuntimeImage,
      ".",
    ]);

    const keyFile = join(fixture.directory, browserDirectory, "browser-tls.key");
    for (const invalid of [
      "relative/ca.crt",
      join(withCa.directory, "bad,comma.crt"),
      join(withCa.directory, "missing.crt"),
      withCa.directory,
      keyFile,
    ]) {
      const rejected = await createFixture(t);
      const result = await runDevUp(["--", ...composeOptions(rejected)], {
        ...rejected.env,
        OCC_DEVELOPMENT_BUILD_CA_FILE: invalid,
      });
      assert.notEqual(result.status, 0, invalid);
      assert.match(result.stderr, /OCC_DEVELOPMENT_BUILD_CA_FILE/);
      const logs = await readEngineInvocations(rejected.dockerLog);
      assert.equal(
        logs.some((entry) => entry.args[0] === "build"),
        false,
        invalid,
      );
      assert.deepEqual(await bootstrapInputDirectories(rejected), [], invalid);
    }
  });
});

test("dev-up starts Docker without Compose options on Bash 3.2", async (t) => {
  // The documented no-options invocation must not trip nounset on an empty Bash array.
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "docker-no-options-service-key.json");

  const result = await runDevUp(["--key-output", keyOutput], fixture.env);

  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? "dev-up did not exit");
  assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);
  assert.match(result.stdout, /Container engine: Docker/);
  assert.match(
    result.stdout,
    /Browser console: https:\/\/console\.occ-docker-[a-f0-9]+\.oce\.localhost:8443\/console\//,
  );
  assert.match(result.stdout, /Browser CA certificate: .*browser-ca\.crt/);
});

test("dev-up refuses an invalid source identity before building or starting Compose", async (t) => {
  for (const [name, change] of [
    [
      "timestamp",
      (source: RuntimeSource) => ({ ...source, buildTimestamp: "2026-02-30T00:00:00Z" }),
    ],
    [
      "partial managed policy",
      (source: RuntimeSource) => ({ ...source, requiredMcpPolicy: { commit: "a".repeat(40) } }),
    ],
    ["null managed policy", (source: RuntimeSource) => ({ ...source, requiredMcpPolicy: null })],
  ] as const) {
    await t.test(name, async (t) => {
      const fixture = await createFixture(t);
      const sourcePath = join(fixture.fixtureRepository, "deploy/runtime/openclaw-source.json");
      const source = await readRuntimeSource(sourcePath);
      // Invalid source or policy identity must not reach a build or start a stack.
      await writeFile(sourcePath, JSON.stringify(change(source)));
      const result = await runDevUp([], fixture.env);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /cannot read a valid deploy\/runtime\/openclaw-source.json/);
      const dockerLogs = await readEngineInvocations(fixture.dockerLog);
      assert.ok(dockerLogs.every((entry) => entry.args[0] !== "build"));
      const composeCommands = composeInvocations(dockerLogs);
      assert.ok(composeCommands.every((entry) => !entry.args.includes("up")));
    });
  }
});

test("dev-up preserves a selected custom runtime image and skips the quickstart build", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "custom-service-key.json");
  const env = { ...fixture.env, OPENCLAW_DEV_PORT: "4137" };
  const override = await customRuntimeOverride(fixture);
  // A prebuilt selection does not consume this checkout's runtime source identity.
  await writeFile(join(fixture.fixtureRepository, "deploy/runtime/openclaw-source.json"), "{}");
  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture, override)],
    env,
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /API URL: http:\/\/127\.0\.0\.1:4137/);
  assert.doesNotMatch(result.stderr, /Building the runtime image/);
  const dockerLogs = await readEngineInvocations(fixture.dockerLog);
  assert.ok(
    dockerLogs.some((entry) => entry.args.join(" ") === "image inspect custom-runtime:local"),
  );
  assert.equal(
    dockerLogs.some((entry) => entry.args[0] === "build"),
    false,
  );
  assert.equal(
    dockerLogs.some(
      (entry) =>
        entry.args[0] === "compose" &&
        entry.args.includes("up") &&
        entry.env.OCC_DOCKER_RUNTIME_IMAGE === defaultRuntimeImage,
    ),
    false,
  );
});

test("dev-up applies per-image overrides on top of the shared runtime image", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "mixed-runtime-service-key.json");
  const override = await perImageOverride(fixture);

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture, override)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr);
  const dockerLogs = await readEngineInvocations(fixture.dockerLog);
  assert.ok(
    dockerLogs.some((entry) => entry.args.join(" ") === "image inspect custom-gateway:local"),
  );
  assert.ok(
    dockerLogs.some((entry) => entry.args.join(" ") === "image inspect shared-runtime:local"),
  );
  assert.equal(
    dockerLogs.some((entry) => entry.args[0] === "build"),
    false,
  );
});

test("dev-up rejects a public controller port rendered by real Compose", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "public-controller-key.json");
  const override = await publicControllerOverride(fixture);

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture, override)],
    fixture.env,
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /configuration failed: (?:Error: )?Compose controller port must publish only on loopback/,
  );
  const dockerLogs = await readEngineInvocations(fixture.dockerLog);
  assert.equal(
    dockerLogs.some((entry) => entry.args[0] === "compose" && entry.args.includes("up")),
    false,
  );
});

async function ownedKeyDirectories(fixture: { directory: string }) {
  // TMPDIR is the fixture directory, so dev-up creates its key directories here.
  return (await readdir(fixture.directory)).filter((name) =>
    name.startsWith("openclaw-dev-up-key."),
  );
}

async function bootstrapInputDirectories(fixture: { directory: string }) {
  return (await readdir(fixture.directory)).filter((name) =>
    name.startsWith("openclaw-bootstrap-inputs."),
  );
}

// Cleanup command and Compose project ownership

async function runPrintedCleanup(stdout: string, cwd: string, env: NodeJS.ProcessEnv) {
  const command = stdout.match(/^Cleanup:\n {2}(.+)$/m)?.[1];
  assert.ok(command, stdout);
  const stopped = await runCommand("/bin/bash", ["-c", command], { cwd, env });
  assert.equal(stopped.status, 0, stopped.stderr);
}

for (const engine of ["docker", "podman"] as const) {
  test(`printed cleanup preserves the ${engine} Compose selection through occ dev down`, async (t) => {
    const fixture = await createFixture(t, { engine, macosPodmanMachine: "rootful" });
    const overlay = join(fixture.directory, "user's $overlay.yaml");
    const project = engine === "podman" ? "oce-dev-up-test" : "printed-cleanup";
    await writeFile(overlay, `name: ${project}\nservices: {}\n`);
    const settings = ["--env-file", fixture.emptyEnv, "--project-name", project];
    const files = ["-f", "compose.yaml", "-f", overlay];
    const env: NodeJS.ProcessEnv = { ...fixture.env, COMPOSE_PROJECT_NAME: "overridden-project" };
    let options: string[];
    let expected: string[];
    if (engine === "podman") {
      // The Podman fixture has an isolated PATH. The printed command uses env.
      await symlink("/usr/bin/env", join(fixture.directory, "bin", "env"));
      env.COMPOSE_FILE = ["compose.yaml", overlay].join("|");
      env.COMPOSE_PATH_SEPARATOR = "|";
      options = settings;
      expected = [
        ...files,
        ...settings,
        "-f",
        join(fixture.fixtureRepository, "compose.podman.yaml"),
      ];
    } else {
      options = [...settings, ...files, "-f", overlay];
      expected = options;
    }

    const started = await runDevUp(["--", ...options], env);
    assert.equal(started.status, 0, started.stderr);
    await runPrintedCleanup(started.stdout, fixture.fixtureRepository, fixture.env);
    const calls = await readEngineInvocations(
      engine === "podman" ? fixture.podmanLog : fixture.dockerLog,
    );
    const cleanup = calls.filter(({ args }) => args.includes("down"));
    assert.deepEqual(
      cleanup.map(({ args }) => args),
      [
        [
          "compose",
          ...expected,
          "--project-name",
          project,
          "-f",
          join(fixture.fixtureRepository, "compose.native-admin.yaml"),
          "down",
        ],
      ],
    );
    if (engine === "podman") {
      const [stoppedProject] = cleanup;
      assert.ok(stoppedProject, "expected a Podman shutdown");
      assert.equal(stoppedProject.env.CONTAINER_CONNECTION, "podman-machine-default-root");
      assert.equal(
        stoppedProject.env.PODMAN_COMPOSE_PROVIDER,
        join(fixture.directory, "bin", "podman-compose"),
      );
    }
  });
}

for (const selection of ["environment", "explicit", "default", "interpolated"] as const) {
  test(`printed cleanup targets the ${selection} project in a different shell`, async (t) => {
    const fixture = await createFixture(t);
    if (fixture.env.DEV_UP_REAL_COMPOSE_FORMAT !== "json") {
      t.skip("Docker Compose is required to compare resolved Docker project names");
      return;
    }
    const original = { ...fixture.env };
    delete original.COMPOSE_PROJECT_NAME;
    const startup =
      selection === "default" || selection === "interpolated"
        ? original
        : { ...original, COMPOSE_PROJECT_NAME: "command-scoped-project" };
    const later =
      selection === "environment"
        ? original
        : { ...original, COMPOSE_PROJECT_NAME: "unrelated-project" };
    const options = ["--env-file", fixture.emptyEnv];
    if (selection === "explicit") {
      options.push("-p", "explicit-project");
    }
    if (selection === "interpolated") {
      const overlay = join(fixture.directory, "project.yaml");
      await writeFile(overlay, "name: ${STACK_NAME:-fallback-project}\n");
      options.push("-f", "compose.yaml", "-f", overlay);
      startup.STACK_NAME = "interpolated-project";
      delete later.COMPOSE_PROJECT_NAME;
      later.STACK_NAME = "other-interpolated-project";
    }
    const expectedProject = {
      interpolated: "interpolated-project",
      default: "openclaw-enterprise-development",
      environment: "command-scoped-project",
      explicit: "explicit-project",
    }[selection];
    const started = await runDevUp(["--", ...options], startup);
    assert.equal(started.status, 0, started.stderr);
    await runPrintedCleanup(started.stdout, fixture.fixtureRepository, later);

    const calls = composeInvocations(await readEngineInvocations(fixture.dockerLog));
    const renderCommand = fixture.env.DEV_UP_REAL_COMPOSE_COMMAND;
    assert.ok(renderCommand, "expected the real Compose executable");
    for (const [verb, shell] of [
      ["up", startup],
      ["down", later],
    ] as const) {
      const call = calls.find(({ args }) => args.includes(verb));
      assert.ok(call, verb);
      const options = call.args.slice(1, call.args.indexOf(verb));
      const rendered = await runCommand(
        renderCommand,
        ["compose", ...options, "config", "--format", "json"],
        {
          cwd: fixture.fixtureRepository,
          env: {
            ...shell,
            PATH: fixture.env.DEV_UP_REAL_PATH,
            ...browserEnvironment,
            DOCKER_HOST: `unix://${fixture.directory}/absent.sock`,
            OCC_DEVELOPMENT_BROWSER_PORT: "8443",
            OCC_DEVELOPMENT_BROWSER_TLS_CERT: "/fixture/tls.crt",
            OCC_DEVELOPMENT_BROWSER_TLS_KEY: "/fixture/tls.key",
            OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE: "/fixture/admin-password",
            OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE: "/fixture/admin-service-key",
          },
        },
      );
      assert.equal(rendered.status, 0, rendered.stderr);
      const project: unknown = JSON.parse(rendered.stdout);
      assert.ok(isRecord(project) && typeof project.name === "string", verb);
      assert.equal(project.name, expectedProject, verb);
    }
  });
}

test("Compose shutdown keeps copied service keys and leaves Namespace networks to Docker Compute", async (t) => {
  const fixture = await createFixture(t);
  const options = composeOptions(fixture);
  const started = await runDevUp(["--", ...options], fixture.env);
  assert.equal(started.status, 0, started.stderr);
  const [created] = await ownedKeyDirectories(fixture);
  assert.ok(created, "expected a copied service key directory");
  const key = join(fixture.directory, created, "initial-admin-service-key.json");
  assert.ok(started.stdout.includes(`Service key file: ${key}`), started.stdout);
  const copy = await readFile(key, "utf8");
  assert.match(JSON.parse(copy).data.key, /^occ_[A-Za-z0-9_-]{43}$/);

  // Older launchers shared one list across all projects in this checkout.
  const [browser] = (await readdir(fixture.directory)).filter((name) =>
    name.startsWith("occ-docker-"),
  );
  assert.ok(browser, "expected a Compose browser state directory");
  const record = join(fixture.directory, browser, "dev-up-key-directories");
  const other = join(fixture.directory, "openclaw-dev-up-key.other");
  await mkdir(other, { mode: 0o700 });
  const otherKey = join(other, "initial-admin-service-key.json");
  await writeFile(otherKey, "other project", { mode: 0o600 });
  const entries = `${join(fixture.directory, created)}\n${other}\n`;
  // Startup must not have created the shared record. Seed it as an older launcher would.
  await writeFile(record, entries, { flag: "wx", mode: 0o600 });

  const before = (await readEngineInvocations(fixture.dockerLog)).length;
  const stopped = await runCommand(fixture.cli, ["dev", "down", "--volumes", "--", ...options], {
    cwd: fixture.fixtureRepository,
    env: fixture.env,
  });
  assert.equal(stopped.status, 0, stopped.stderr);
  const calls = (await readEngineInvocations(fixture.dockerLog))
    .slice(before)
    .map(({ args }) => args);
  assert.deepEqual(
    calls.filter((args) => args.includes("down")),
    [
      [
        "compose",
        ...options,
        "-f",
        join(fixture.fixtureRepository, "compose.native-admin.yaml"),
        "down",
        "--volumes",
      ],
    ],
  );
  assert.deepEqual(
    calls.filter((args) => args[0] === "network" || args.includes("psql")),
    [],
  );
  assert.equal(await readFile(key, "utf8"), copy);
  assert.equal(await readFile(otherKey, "utf8"), "other project");
  assert.equal(await readFile(record, "utf8"), entries);
});

// Readiness and service key custody

test("a failed dev-up removes the empty service key directory it created", async (t) => {
  const fixture = await createFixture(t, { scenario: "bootstrap-failed" });

  // Startup fails before the key copy, so its key directory is still empty.
  const result = await runDevUp(["--", ...composeOptions(fixture)], fixture.env);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /startup failed: bootstrap exited with 1/);
  assert.deepEqual(await ownedKeyDirectories(fixture), []);
});

test("dev-up refuses an existing key destination before invoking Compose", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "existing-service-key.json");
  await writeFile(keyOutput, "keep-existing\n", { mode: 0o600 });

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 2);
  assert.match(result.stderr, /key output failed: destination already exists/);
  assert.equal(await readFile(keyOutput, "utf8"), "keep-existing\n");
  assert.equal((await readEngineInvocations(fixture.dockerLog)).length, 0);
});

test("dev-up keeps private inputs after handing them to Compose for mount preparation", async (t) => {
  const fixture = await createFixture(t, { scenario: "bootstrap-prepare-failed" });
  const result = await runDevUp(["--", ...composeOptions(fixture)], fixture.env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /docker Compose failed: exit status 42/);
  assert.match(result.stderr, /could not prepare private bootstrap/);
  const bundle = result.stdout.match(/^Bootstrap input files: (.+)$/m)?.[1];
  assert.ok(bundle);
  assert.equal((await stat(bundle)).mode & 0o777, 0o700);
  assert.equal((await stat(join(bundle, "mount-admin-service-key"))).mode & 0o777, 0o600);
});

test("dev-up fails closed when bootstrap exits unsuccessfully", async (t) => {
  const fixture = await createFixture(t, { scenario: "bootstrap-failed" });
  const keyOutput = join(fixture.directory, "bootstrap-failure-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /startup failed: bootstrap exited with 1/);
  assert.match(result.stderr, /diagnostic: docker compose .* ps --all bootstrap/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
  const dockerLogs = await readEngineInvocations(fixture.dockerLog);
  assert.equal(
    dockerLogs.some((entry) => entry.args[0] === "compose" && entry.args.includes("cp")),
    false,
  );
  assert.equal((await readJsonLines(fixture.occLog)).length, 0);
});

test("dev-up fails closed when the worker exits before readiness", async (t) => {
  const fixture = await createFixture(t, { scenario: "worker-exited" });
  const keyOutput = join(fixture.directory, "readiness-failure-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /startup failed: worker exited with 1/);
  assert.match(result.stderr, /diagnostic: docker compose .* logs worker/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
  const dockerLogs = await readEngineInvocations(fixture.dockerLog);
  assert.equal(
    dockerLogs.some((entry) => entry.args[0] === "compose" && entry.args.includes("cp")),
    false,
  );

  await t.test("browser-proxy exited before readiness", async (t) => {
    const proxyFixture = await createFixture(t, { scenario: "browser-proxy-exited" });
    const proxyResult = await runDevUp(
      [
        "--key-output",
        join(proxyFixture.directory, "proxy-key.json"),
        "--",
        ...composeOptions(proxyFixture),
      ],
      proxyFixture.env,
    );
    assert.notEqual(proxyResult.status, 0);
    assert.match(proxyResult.stderr, /startup failed: browser-proxy exited with 1/);
    assert.match(proxyResult.stderr, /diagnostic: docker compose .* logs browser-proxy/);
    await assert.rejects(readFile(join(proxyFixture.directory, "proxy-key.json")), {
      code: "ENOENT",
    });
  });

  await t.test("startup timeout reports the actual unready service", async (t) => {
    const cases = [
      {
        scenario: "migrate-running" as const,
        message: /startup failed: migrate has not completed within 0s/,
        diagnostic: /diagnostic: docker compose .* ps --all migrate/,
      },
      {
        scenario: "bootstrap-running" as const,
        message: /startup failed: bootstrap has not completed within 0s/,
        diagnostic: /diagnostic: docker compose .* ps --all bootstrap/,
      },
      {
        scenario: "controller-unhealthy" as const,
        message: /startup failed: controller is not healthy within 0s/,
        diagnostic: /diagnostic: docker compose .* logs controller/,
      },
      {
        scenario: "browser-proxy-created" as const,
        message: /startup failed: browser-proxy is not running within 0s/,
        diagnostic: /diagnostic: docker compose .* logs browser-proxy/,
      },
      {
        scenario: "browser-proxy-and-worker-created" as const,
        message: /startup failed: browser-proxy and worker are not running within 0s/,
        diagnostic: /diagnostic: docker compose .* ps --all$/m,
      },
      {
        scenario: "worker-timeout" as const,
        message: /readiness failed: worker readiness probe did not pass within 0s/,
        diagnostic: /diagnostic: docker compose .* logs worker/,
      },
    ];
    await Promise.all(
      cases.map(async ({ scenario, message, diagnostic }) => {
        const timeoutFixture = await createFixture(t, { scenario });
        const scriptPath = join(timeoutFixture.fixtureRepository, "scripts", "dev-up");
        const scriptSource = await readFile(scriptPath, "utf8");
        assert.ok(scriptSource.includes("STARTUP_TIMEOUT_SECONDS=300"));
        await writeFile(
          scriptPath,
          scriptSource.replace("STARTUP_TIMEOUT_SECONDS=300", "STARTUP_TIMEOUT_SECONDS=0"),
          { mode: 0o755 },
        );
        const timeoutResult = await runDevUp(
          [
            "--key-output",
            join(timeoutFixture.directory, `${scenario}-key.json`),
            "--",
            ...composeOptions(timeoutFixture),
          ],
          timeoutFixture.env,
        );
        assert.notEqual(timeoutResult.status, 0, scenario);
        assert.match(timeoutResult.stderr, message, scenario);
        assert.match(timeoutResult.stderr, diagnostic, scenario);
        if (scenario !== "worker-timeout") {
          assert.doesNotMatch(
            timeoutResult.stderr,
            /worker readiness probe did not pass/,
            scenario,
          );
        }
      }),
    );
  });
});

test("dev-up preserves its precreated key when the authenticated installation check is rejected", async (t) => {
  const fixture = await createFixture(t, { scenario: "api-unauthorized" });
  const keyOutput = join(fixture.directory, "unauthorized-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /authorization failed: occ could not read the Installation/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
  await assert.rejects(readFile(keyOutput), { code: "ENOENT" });
  const bundle = result.stdout.match(/^Bootstrap input files: (.+)$/m)?.[1];
  assert.ok(bundle);
  const retained = JSON.parse(await readFile(join(bundle, "client-key.json"), "utf8"));
  assert.match(retained.data.key, /^occ_[A-Za-z0-9_-]{43}$/);
  assert.ok(!(result.stdout + result.stderr).includes(retained.data.key));
});

test("dev-up rejects an Installation response without its server-owned ID", async (t) => {
  const fixture = await createFixture(t, { scenario: "api-mismatch" });
  const keyOutput = join(fixture.directory, "mismatch-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /API did not return an Installation ID/);
  await assert.rejects(readFile(keyOutput), { code: "ENOENT" });
});

test("dev-up resolves Compose env-file password precedence before preparing inputs", async (t) => {
  for (const [override, expected] of [
    [undefined, " synthetic-env-file-password "],
    ["synthetic-shell-password", "synthetic-shell-password"],
    [" synthetic-shell-password \n", " synthetic-shell-password "],
    [" synthetic-shell-password \r\n", " synthetic-shell-password "],
  ]) {
    const fixture = await createFixture(t);
    await writeFile(fixture.emptyEnv, 'OPENCLAW_DEV_PASSWORD=" synthetic-env-file-password "\n');
    delete fixture.env.OPENCLAW_DEV_PASSWORD;
    if (override !== undefined) {
      fixture.env.OPENCLAW_DEV_PASSWORD = override;
    }
    const result = await runDevUp(["--", ...composeOptions(fixture)], fixture.env);
    assert.equal(result.status, 0, result.stderr);
    const bundle = result.stdout.match(/^Bootstrap input files: (.+)$/m)?.[1];
    assert.ok(bundle);
    const password = await readFile(join(bundle, "admin-password"), "utf8");
    assert.equal(password === expected, true);
    assert.ok(!(result.stdout + result.stderr).includes(password));
  }
});

test("dev-up refuses retained PostgreSQL storage before starting Compose", async (t) => {
  const fixture = await createFixture(t, { scenario: "postgres-volume-exists" });
  const keyOutput = join(fixture.directory, "unregistered-key.json");
  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PostgreSQL storage already exists.*retained client-key.json/);
  assert.doesNotMatch(result.stdout, /^Bootstrap input files:/m);
  assert.deepEqual(await bootstrapInputDirectories(fixture), []);
  await assert.rejects(readFile(keyOutput), { code: "ENOENT" });
  const calls = await readEngineInvocations(fixture.dockerLog);
  assert.equal(
    calls.some(({ args }) => args[0] === "compose" && args.includes("up")),
    false,
  );

  await t.test(
    "pre-start configuration refusal also removes bootstrap input directory",
    async (t) => {
      const rejected = await createFixture(t);
      const override = await publicControllerOverride(rejected);
      const rejectedResult = await runDevUp(
        ["--", ...composeOptions(rejected, override)],
        rejected.env,
      );
      assert.notEqual(rejectedResult.status, 0);
      assert.doesNotMatch(rejectedResult.stdout, /^Bootstrap input files:/m);
      assert.deepEqual(await bootstrapInputDirectories(rejected), []);
    },
  );
});

// Container engine selection and Compose file arguments

test("dev-up selects Podman when no docker command exists and completes the supported lifecycle", async (t) => {
  // The isolated fixture PATH deliberately contains no docker executable, proving Podman is
  // selected directly rather than through an operator-provided Docker compatibility alias.
  const fixture = await createFixture(t, { engine: "podman" });
  const keyOutput = join(fixture.directory, "podman-service-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? "dev-up did not exit");
  assert.match(result.stdout, /Container engine: Podman/);
  assert.ok(
    result.stdout.includes(
      `Cleanup:\n  env OCC_DEVELOPMENT_COMPUTE_DRIVER=docker OCC_DEVELOPMENT_CONTAINER_ENGINE=podman ${fixture.occCli} dev down -- `,
    ),
  );
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
  const retained = JSON.parse(await readFile(keyOutput, "utf8"));
  assert.match(retained.data.key, /^occ_[A-Za-z0-9_-]{43}$/);
  assert.ok(!(result.stdout + result.stderr).includes(retained.data.key));

  const invocations = await readEngineInvocations(fixture.podmanLog);
  assert.ok(invocations.some((entry) => entry.args[0] === "info"));
  assert.ok(
    invocations.some(
      (entry) =>
        entry.args.includes("up") &&
        entry.args.includes("--no-build") &&
        entry.env.PODMAN_COMPOSE_PROVIDER?.endsWith("/podman-compose") &&
        entry.env.OCC_CONTAINER_ENGINE_SOCKET === fixture.podmanSocket,
    ),
  );
  assert.ok(
    invocations.some(
      (entry) =>
        entry.args.includes("build") &&
        entry.args.at(-1) === "migrate" &&
        entry.args.some((argument) => argument.endsWith("/compose.podman.yaml")),
    ),
    "Podman must build the shared application image once before starting services",
  );
  assert.ok(
    invocations.some(
      (entry) =>
        entry.args.includes("config") &&
        entry.args.some((argument) => argument.endsWith("/compose.podman.yaml")) &&
        !entry.args.includes("--format") &&
        !entry.args.includes("json"),
    ),
  );
  assert.ok(
    invocations.some((entry) => entry.args.includes("ps") && !entry.args.includes("--all")),
  );
  assert.equal(
    invocations.some((entry) => entry.args.includes("cp")),
    false,
  );
  assert.equal(await readEngineInvocations(fixture.dockerLog).then((entries) => entries.length), 0);

  assert.ok(
    invocations.some(
      (entry) =>
        entry.args.includes("build") &&
        entry.args.at(-1) === "browser-proxy" &&
        entry.args.some((argument) => argument.endsWith("/compose.native-admin.yaml")),
    ),
    "Podman must build browser-proxy when compose.native-admin.yaml is active before compose up --no-build",
  );

  await t.test(
    "compose.podman.yaml stays scoped to base services without compose.native-admin.yaml",
    () => {
      const rendered = composeConfiguration(["compose.yaml", "compose.podman.yaml"], {
        COMPOSE_PROJECT_NAME: "oce-podman-shared",
        OCC_CONTAINER_ENGINE_SOCKET: fixture.podmanSocket,
      });
      assert.ok(isRecord(rendered.services));
      for (const name of ["migrate", "controller", "bootstrap", "worker"]) {
        const service: unknown = rendered.services[name];
        assert.ok(isRecord(service), name);
        assert.equal(service.image, "oce-podman-shared-application", name);
      }
      assert.equal("browser-proxy" in rendered.services, false);
    },
  );

  await t.test("fails fast on Linux when podman.socket is absent", async (t) => {
    const stopped = await createFixture(t, { engine: "podman", podmanSocketMissing: true });
    const stoppedResult = await runDevUp(
      [
        "--key-output",
        join(stopped.directory, "unused-key.json"),
        "--",
        ...composeOptions(stopped),
      ],
      stopped.env,
    );
    assert.equal(stoppedResult.status, 1);
    assert.match(
      stoppedResult.stderr,
      /prerequisite failed: Podman API socket does not exist at .*podman\.sock/,
    );
    assert.deepEqual(await bootstrapInputDirectories(stopped), []);
    const calls = await readEngineInvocations(stopped.podmanLog);
    assert.equal(
      calls.some(
        (entry) =>
          entry.args[0] === "build" ||
          (entry.args[0] === "compose" &&
            (entry.args.includes("config") ||
              entry.args.includes("build") ||
              entry.args.includes("up"))),
      ),
      false,
    );
  });
});

test("dev-up converts Podman Compose YAML via occ dev yaml-to-json without yq on PATH", async (t) => {
  const fixture = await createFixture(t, { engine: "podman", podmanYamlConfig: true });
  const binDirectory = join(fixture.directory, "bin");
  assert.equal(fixture.env.PATH, binDirectory);
  await assert.rejects(stat(join(binDirectory, "yq")), { code: "ENOENT" });

  const keyOutput = join(fixture.directory, "podman-yaml-service-key.json");
  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? "dev-up did not exit");
  assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);
  assert.match(result.stdout, /Container engine: Podman/);
  assert.match(result.stdout, /API URL: http:\/\/127\.0\.0\.1:3000/);

  await t.test("occ dev yaml-to-json works outside a repository checkout", async () => {
    const converted = await runCommand(
      "/bin/bash",
      [
        "-c",
        'printf "services:\\n  controller:\\n    ports:\\n      - 3000\\n" | "$1" dev yaml-to-json',
        "_",
        fixture.cli,
      ],
      { cwd: fixture.directory, env: fixture.env },
    );
    assert.equal(converted.status, 0, converted.stderr);
    assert.equal(converted.stdout, '{"services":{"controller":{"ports":[3000]}}}\n');
  });

  await t.test("fails closed when Podman Compose config emits invalid YAML", async (t) => {
    const invalid = await createFixture(t, { engine: "podman", scenario: "invalid-compose-yaml" });
    await assert.rejects(stat(join(invalid.directory, "bin", "yq")), { code: "ENOENT" });
    const unusedKey = join(invalid.directory, "unused-key.json");

    const invalidResult = await runDevUp(
      ["--key-output", unusedKey, "--", ...composeOptions(invalid)],
      invalid.env,
    );

    assert.equal(invalidResult.status, 1);
    assert.match(
      invalidResult.stderr,
      /configuration failed: could not convert the resolved Podman Compose configuration to JSON/,
    );
    assert.match(invalidResult.stderr, /diagnostic: podman compose .* config$/m);
    assert.deepEqual(await bootstrapInputDirectories(invalid), []);
    await assert.rejects(stat(unusedKey), { code: "ENOENT" });
    const calls = await readEngineInvocations(invalid.podmanLog);
    assert.equal(
      calls.some(
        (entry) =>
          entry.args[0] === "build" ||
          (entry.args[0] === "compose" &&
            (entry.args.includes("build") || entry.args.includes("up"))),
      ),
      false,
    );
  });
});

test("dev-up trusts only the rootful macOS Podman machine gateway", async (t) => {
  // Podman machine forwards a host-loopback publication from its private gateway,
  // which is outside the Compose bridge and must be trusted as one exact peer.
  const fixture = await createFixture(t, { engine: "podman", macosPodmanMachine: "rootful" });
  const keyOutput = join(fixture.directory, "podman-macos-service-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? "dev-up did not exit");
  const invocations = await readEngineInvocations(fixture.podmanLog);
  assert.ok(
    invocations.some(
      (entry) =>
        entry.args.includes("up") &&
        entry.env.OCC_DEVELOPMENT_TRUSTED_FORWARDER_CIDR === "192.168.127.1/32" &&
        entry.env.CONTAINER_CONNECTION === "podman-machine-default-root",
    ),
  );
  assert.match(result.stdout, /CONTAINER_CONNECTION=podman-machine-default-root .*\/occ dev down/);
});

test("dev-up honors an effective rootless macOS Podman connection", async (t) => {
  // A rootless publication reaches the controller from inside the Compose bridge,
  // so it must not inherit the rootful machine gateway trust.
  const fixture = await createFixture(t, {
    engine: "podman",
    macosPodmanMachine: "rootful",
    containerConnection: "podman-machine-default",
  });
  const keyOutput = join(fixture.directory, "podman-macos-rootless-service-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? "dev-up did not exit");
  const invocations = await readEngineInvocations(fixture.podmanLog);
  assert.ok(
    invocations.some(
      (entry) =>
        entry.args.includes("up") &&
        !entry.env.OCC_DEVELOPMENT_TRUSTED_FORWARDER_CIDR &&
        entry.env.CONTAINER_CONNECTION === "podman-machine-default",
    ),
  );
  assert.match(result.stdout, /CONTAINER_CONNECTION=podman-machine-default .*\/occ dev down/);
  assert.equal(
    invocations.some((entry) => entry.args[0] === "machine" && entry.args[1] === "ssh"),
    false,
  );
});

test("dev-up rejects a macOS Podman host override that does not identify a machine", async (t) => {
  // Gateway trust must remain bound to a machine connection that dev-up can inspect.
  const fixture = await createFixture(t, {
    engine: "podman",
    macosPodmanMachine: "rootful",
    containerHost: "unix:///tmp/opaque-podman.sock",
  });

  const result = await runDevUp(
    ["--key-output", join(fixture.directory, "unused-service-key.json")],
    fixture.env,
  );

  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /CONTAINER_HOST does not identify a supported local Podman machine connection/,
  );
  assert.equal(
    (await readEngineInvocations(fixture.podmanLog)).some((entry) => entry.args.includes("up")),
    false,
  );
});

test("dev-up starts Podman without Compose options on Bash 3.2", async (t) => {
  // The documented no-options invocation must not trip nounset on an empty Bash array.
  const fixture = await createFixture(t, { engine: "podman" });
  const keyOutput = join(fixture.directory, "podman-no-options-service-key.json");

  const result = await runDevUp(["--key-output", keyOutput], fixture.env);

  assert.equal(result.status, 0, result.stderr ?? result.error?.message ?? "dev-up did not exit");
  assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);
  assert.match(result.stdout, /Container engine: Podman/);
});

test("dev-up honors Podman Compose file selection from the environment and explicit flags", async (t) => {
  // A security override selected through the environment must participate in validation.
  const fixture = await createFixture(t, { engine: "podman" });
  const keyOutput = join(fixture.directory, "podman-compose-file-service-key.json");
  const override = await publicControllerOverride(fixture);
  const env = {
    ...fixture.env,
    COMPOSE_FILE: ["compose.yaml", override].join(delimiter),
  };

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", "--project-name", "oce-dev-up-compose-file-test"],
    env,
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /configuration failed: (?:Error: )?Compose controller port must publish only on loopback/,
  );
  const invocations = await readEngineInvocations(fixture.podmanLog);
  assert.equal(
    invocations.some((entry) => entry.args.includes("up")),
    false,
  );

  // Podman 4.9 can read an "h" in -fFILE as help. Check the arguments Podman
  // receives as well as the configuration its Compose provider actually renders.
  for (const form of ["split", "attached", "short equals", "long split", "long equals"] as const) {
    await t.test(form, async (t) => {
      const explicit = await createFixture(t, { engine: "podman" });
      const sourceDirectory = join(explicit.directory, "source with spaces");
      const repository = explicit.env.DEV_UP_REPOSITORY;
      assert.ok(repository, "expected the checkout directory");
      await symlink(repository, sourceDirectory);
      const selectedFile = join(sourceDirectory, "compose.yaml");
      const missingFile = join(explicit.directory, "missing-compose.yaml");
      const fileArgs = {
        split: ["-f", selectedFile],
        attached: [`-f${selectedFile}`, "-f-dash.yaml", "-f==equals.yaml"],
        "short equals": [`-f=${selectedFile}`],
        "long split": ["--file", selectedFile],
        "long equals": [`--file=${selectedFile}`],
      }[form];
      const options = ["--env-file", explicit.emptyEnv];
      const projectOptions = ["--project-name", "oce-dev-up-explicit-files"];
      const overlay = join(explicit.directory, "another file.yaml");
      await writeFile(overlay, "services: {}\n");
      if (form === "attached") {
        for (const file of ["-dash.yaml", "=equals.yaml"]) {
          await writeFile(join(explicit.directory, file), "services: {}\n");
        }
      }
      const result = await runDevUp(
        [
          "--key-output",
          join(explicit.directory, "explicit-service-key.json"),
          "--",
          ...options,
          ...fileArgs,
          ...projectOptions,
          "--file",
          overlay,
        ],
        { ...explicit.env, DEV_UP_REPOSITORY: explicit.directory, COMPOSE_FILE: missingFile },
      );

      assert.equal(result.status, 0, result.stderr ?? result.error?.message);
      assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);
      assert.match(result.stdout, /API URL: http:\/\/127\.0\.0\.1:3000/);
      const calls = composeInvocations(await readEngineInvocations(explicit.podmanLog));
      assert.ok(calls.some((entry) => entry.args.includes("config")));
      let expectedFiles = fileArgs;
      if (form === "attached") {
        expectedFiles = [`--file=${selectedFile}`, "--file=-dash.yaml", "--file==equals.yaml"];
      } else if (form === "short equals") {
        expectedFiles = [`--file=${selectedFile}`];
      }
      const socketOverride = join(explicit.fixtureRepository, "compose.podman.yaml");
      const expected = [
        "compose",
        ...options,
        ...expectedFiles,
        ...projectOptions,
        "--file",
        overlay,
        "-f",
        socketOverride,
      ];
      for (const { args } of calls) {
        assert.deepEqual(args.slice(0, expected.length), expected);
        assert.ok(!args.includes(missingFile));
      }

      await prepareLifecycleCommands(explicit, "success", { engine: "podman" });
      const down = await runCommand(
        explicit.cli,
        [
          "dev",
          "down",
          "--volumes",
          "--",
          ...options,
          ...fileArgs,
          ...projectOptions,
          "--file",
          overlay,
        ],
        {
          cwd: explicit.fixtureRepository,
          env: { ...explicit.env, COMPOSE_FILE: missingFile },
        },
      );
      assert.equal(down.status, 0, down.stderr);
      const cleanupCalls = await readLifecycleInvocations(explicit.env.SAFETY_LOG);
      const cleanup = cleanupCalls.find(({ args }) => args.includes("down"));
      assert.deepEqual(cleanup?.args, [
        ...expected.slice(0, -1),
        "compose.podman.yaml",
        "-f",
        join(explicit.fixtureRepository, "compose.native-admin.yaml"),
        "down",
        "--volumes",
      ]);
    });
  }
});

test("Podman entry points reject empty or missing Compose file values before mutation", async (t) => {
  for (const fileArgs of [["-f="], ["--file="], ["-f", ""], ["--file", ""], ["-f"], ["--file"]]) {
    await t.test(JSON.stringify(fileArgs), async (t) => {
      const fixture = await createFixture(t, { engine: "podman" });
      await prepareLifecycleCommands(fixture, "success", { engine: "podman" });
      const env: NodeJS.ProcessEnv = { ...fixture.env, COMPOSE_FILE: "must-not-select.yaml" };
      const results = [
        await runDevUp(["--", ...fileArgs], env),
        await runCommand(fixture.cli, ["dev", "down", "--", ...fileArgs], {
          cwd: fixture.fixtureRepository,
          env,
        }),
      ];
      for (const result of results) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /--file requires a Compose file path/);
      }
      const calls = await readLifecycleInvocations(env.SAFETY_LOG);
      assert.ok(calls.every(({ args }) => !args.includes("up") && !args.includes("down")));
    });
  }
});

test("dev-up accepts Docker when its server omits the platform name", async (t) => {
  // Docker-compatible server metadata may omit Platform.Name while the required
  // engine and Compose capabilities remain available.
  const fixture = await createFixture(t, { dockerPlatformName: "" });
  const keyOutput = join(fixture.directory, "docker-no-platform-service-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Container engine: Docker/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
});

test("dev-up recognizes a docker command backed by Podman and uses the Podman path", async (t) => {
  // Podman can install a docker compatibility symlink whose version text does not identify
  // Podman. Selection must follow supported Compose behavior instead of the executable name.
  const fixture = await createFixture(t, { engine: "podman", dockerAlias: true });
  const keyOutput = join(fixture.directory, "podman-alias-service-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Container engine: Podman/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
});

test("dev-up recognizes a JSON-capable Docker CLI connected to Podman", async (t) => {
  // Docker CLI formatting adds Engine even when the server reports Podman Engine.
  // The distribution-style platform, DockerRootDir and Compose availability
  // cannot override that explicit Podman identity.
  const fixture = await createFixture(t, {
    engine: "podman",
    dockerAlias: true,
    podmanDockerApi: true,
    podmanJsonConfig: true,
  });
  const keyOutput = join(fixture.directory, "podman-json-alias-service-key.json");

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture)],
    fixture.env,
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Container engine: Podman/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(serviceKey));
});

test("Compose dev-up refuses explicit Docker when its CLI is connected to Podman", async (t) => {
  const fixture = await createFixture(t, {
    engine: "podman",
    dockerAlias: true,
    podmanDockerApi: true,
    podmanJsonConfig: true,
  });
  const keyOutput = join(fixture.directory, "podman-explicit-compose-service-key.json");
  const result = await runDevUp(["--key-output", keyOutput, "--", ...composeOptions(fixture)], {
    ...fixture.env,
    OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
  });
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /a running Docker Engine with Docker Compose or Podman with podman-compose is required/,
  );
  const calls = await readEngineInvocations(fixture.podmanLog);
  assert.ok(calls.some(({ args }) => args.join(" ") === "version --format {{json .Server}}"));
  assert.equal(
    calls.some(({ args }) => args[0] !== "version"),
    false,
  );
  await assert.rejects(stat(keyOutput), { code: "ENOENT" });
});

test("Kubernetes dev-up refuses explicit Docker when its CLI is connected to Podman", async (t) => {
  const fixture = await createFixture(t, {
    engine: "podman",
    dockerAlias: true,
    podmanDockerApi: true,
  });
  // These prerequisites must be discoverable, but selection must reject the
  // server before invoking a cluster command or acquiring any state.
  for (const name of ["k3d", "kubectl"]) {
    await writeFile(join(fixture.directory, "bin", name), "#!/bin/sh\nexit 99\n", {
      mode: 0o755,
    });
  }
  await symlink(process.execPath, join(fixture.directory, "bin", "node"));
  const stateDirectory = join(fixture.directory, "kubernetes-state");
  const keyOutput = join(fixture.directory, "podman-explicit-docker-service-key.json");
  const result = await runCommand(fixture.cli, ["dev", "up", "--key-output", keyOutput], {
    cwd: fixture.fixtureRepository,
    env: {
      ...fixture.env,
      OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
      OCC_DEVELOPMENT_CONTROL_PLANE: "compose",
      OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
      OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
    },
  });

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /a running docker container engine with its Compose provider is required/,
  );
  assert.deepEqual(
    (await readEngineInvocations(fixture.podmanLog)).map(({ args }) => args),
    [["version", "--format", "{{json .Server}}"]],
    "explicit Docker refusal must precede info, Compose and startup effects",
  );
  await assert.rejects(stat(stateDirectory), { code: "ENOENT" });
  await assert.rejects(stat(keyOutput), { code: "ENOENT" });
});

test("dev-up rejects the Docker Fluentd logging override when Podman is selected", async (t) => {
  const fixture = await createFixture(t, { engine: "podman" });
  const keyOutput = join(fixture.directory, "podman-logging-service-key.json");
  const options = composeOptions(fixture);
  options.splice(4, 0, "-f", "compose.logging.yaml");

  const result = await runDevUp(["--key-output", keyOutput, "--", ...options], fixture.env);

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /configuration failed: (?:Error: )?Docker Fluentd logging is not supported with Podman/,
  );
  const invocations = await readEngineInvocations(fixture.podmanLog);
  assert.equal(
    invocations.some((entry) => entry.args.includes("up")),
    false,
  );
});

test("dev-up rejects a public controller port rendered by Podman Compose", async (t) => {
  // Podman Compose emits short port strings instead of Docker Compose's resolved objects;
  // the same loopback-only security boundary must be enforced for both representations.
  const fixture = await createFixture(t, { engine: "podman" });
  const keyOutput = join(fixture.directory, "podman-public-controller-key.json");
  const override = await publicControllerOverride(fixture);

  const result = await runDevUp(
    ["--key-output", keyOutput, "--", ...composeOptions(fixture, override)],
    fixture.env,
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /configuration failed: (?:Error: )?Compose controller port must publish only on loopback/,
  );
  const invocations = await readEngineInvocations(fixture.podmanLog);
  assert.equal(
    invocations.some((entry) => entry.args.includes("up")),
    false,
  );
});

test("dev-up honors an explicitly selected Docker Engine", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "selected-docker-service-key.json");

  const result = await runDevUp(["--key-output", keyOutput], {
    ...fixture.env,
    OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Container engine: Docker/);
});

// Development profile selection and cleanup

test("dev-up rejects an unsupported development selector before startup", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "invalid-selector-service-key.json");

  const result = await runDevUp(["--key-output", keyOutput], {
    ...fixture.env,
    OCC_DEVELOPMENT_CONTAINER_ENGINE: "containerd",
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /OCC_DEVELOPMENT_CONTAINER_ENGINE must be auto, docker, or podman/);
  const invocations = await readEngineInvocations(fixture.dockerLog);
  assert.equal(
    invocations.some((entry) => entry.args.includes("up")),
    false,
  );
});

test("dev-up refuses Keycloak sign-in for the Docker profile before startup", async (t) => {
  const fixture = await createFixture(t);
  const keyOutput = join(fixture.directory, "keycloak-docker-service-key.json");

  // The Docker startup script does not read OCC_DEVELOPMENT_SIGN_IN, so its profile check
  // must refuse it, as occ dev up does, instead of starting a stack without sign-in.
  const result = await runDevUp(["--key-output", keyOutput, "--", ...composeOptions(fixture)], {
    ...fixture.env,
    OCC_DEVELOPMENT_SIGN_IN: "keycloak",
  });

  assert.equal(result.status, 2, result.stderr);
  assert.match(
    result.stderr,
    /OCC_DEVELOPMENT_SIGN_IN=keycloak requires OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes and OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes/,
  );
  assert.equal((await readEngineInvocations(fixture.dockerLog)).length, 0);
  await assert.rejects(stat(keyOutput), { code: "ENOENT" });
});

test("dev-up routes Kubernetes Compute through the unified entry point", async (t) => {
  const fixture = await createFixture(t);
  const result = await runDevUp(["--help"], {
    ...fixture.env,
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /occ dev up/);
});

test("development entry points default to the Kubernetes-only profile", async (t) => {
  const fixture = await createFixture(t);
  const env = { ...fixture.env };
  delete env.OCC_DEVELOPMENT_COMPUTE_DRIVER;
  delete env.OCC_DEVELOPMENT_CONTROL_PLANE;
  delete env.OCC_DEVELOPMENT_SANDBOX_DRIVER;
  env.OCC_DEVELOPMENT_STATE_DIRECTORY = join(fixture.directory, "default-state");

  // With no selector set, both entry points must choose the same Kubernetes-only
  // profile. Only that profile refuses Compose options, before any mutation; the
  // Docker profile would start Compose with them.
  for (const result of [
    await runDevUp(["--", "--env-file", fixture.emptyEnv], env),
    await runCommand(fixture.cli, ["dev", "up", "--", "--env-file", fixture.emptyEnv], {
      cwd: fixture.fixtureRepository,
      env,
    }),
  ]) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Kubernetes-only profile does not accept Compose options/);
  }
  await assert.rejects(stat(env.OCC_DEVELOPMENT_STATE_DIRECTORY), { code: "ENOENT" });
  assert.equal((await readEngineInvocations(fixture.dockerLog)).length, 0);
});

test("explicit Docker Compute keeps the Compose profile through both entry points", async (t) => {
  const fixture = await createFixture(t);
  const env: NodeJS.ProcessEnv = { ...fixture.env, OCC_DEVELOPMENT_COMPUTE_DRIVER: "docker" };
  delete env.OCC_DEVELOPMENT_CONTROL_PLANE;
  delete env.OCC_DEVELOPMENT_SANDBOX_DRIVER;

  // Docker Compute without a control-plane selection must still resolve the
  // Compose control plane, not the Kubernetes default, in both entry points.
  const options = composeOptions(fixture);
  const script = await runDevUp(
    ["--key-output", join(fixture.directory, "script-key.json"), "--", ...options],
    env,
  );
  const cli = await runCommand(
    fixture.cli,
    ["dev", "up", "--key-output", join(fixture.directory, "cli-key.json"), "--", ...options],
    { cwd: fixture.fixtureRepository, env },
  );
  for (const result of [script, cli]) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);
    assert.match(result.stdout, /Container engine: Docker/);
  }
  const starts = (await readEngineInvocations(fixture.dockerLog)).filter(
    (entry) =>
      entry.args[0] === "compose" &&
      entry.args.includes("up") &&
      !entry.args.includes("--no-start"),
  );
  assert.equal(starts.length, 2);
});

test("explicit Kubernetes-only profile rejects Compose options before mutation", async (t) => {
  const fixture = await createFixture(t);
  const env = { ...fixture.env };
  env.OCC_DEVELOPMENT_COMPUTE_DRIVER = "kubernetes";
  env.OCC_DEVELOPMENT_CONTROL_PLANE = "kubernetes";
  env.OCC_DEVELOPMENT_STATE_DIRECTORY = join(fixture.directory, "kubernetes-state");

  // Compose options cannot redirect the explicitly selected Kubernetes-only profile.
  for (const result of [
    await runDevUp(["--", "--env-file", fixture.emptyEnv], env),
    await runCommand(fixture.cli, ["dev", "up", "--", "--env-file", fixture.emptyEnv], {
      cwd: fixture.fixtureRepository,
      env,
    }),
  ]) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Kubernetes-only profile does not accept Compose options/);
  }
  await assert.rejects(stat(env.OCC_DEVELOPMENT_STATE_DIRECTORY), { code: "ENOENT" });
  assert.equal((await readEngineInvocations(fixture.dockerLog)).length, 0);
});

test("development cleanup without selectors stops Docker when no state is recorded", async (t) => {
  const fixture = await createFixture(t);
  await prepareLifecycleCommands(fixture);
  delete fixture.env.OCC_DEVELOPMENT_COMPUTE_DRIVER;
  delete fixture.env.OCC_DEVELOPMENT_CONTROL_PLANE;
  delete fixture.env.OCC_DEVELOPMENT_SANDBOX_DRIVER;
  delete fixture.env.OCC_DEVELOPMENT_STATE_DIRECTORY;
  fixture.env.TMPDIR = fixture.directory;
  const directory = join(fixture.directory, "openclaw-development");

  // Only an absent default state directory sends an unselected cleanup to Compose.
  const result = await runDevDown(fixture.env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    result.stdout.includes(
      `Stopped Docker-compatible development stack (no recorded Kubernetes development state in ${directory}).`,
    ),
    result.stdout,
  );
  const commands = await readLifecycleInvocations(fixture.env.SAFETY_LOG);
  assert.ok(commands.some((entry) => entry.command === "docker" && entry.args.includes("down")));
  assert.equal(
    commands.some((entry) => entry.command === "k3d"),
    false,
  );
});

test("development cleanup without selectors refuses an unusable state directory", async (t) => {
  const fixture = await createFixture(t);
  await prepareLifecycleCommands(fixture);
  delete fixture.env.OCC_DEVELOPMENT_COMPUTE_DRIVER;
  delete fixture.env.OCC_DEVELOPMENT_CONTROL_PLANE;
  delete fixture.env.OCC_DEVELOPMENT_SANDBOX_DRIVER;
  delete fixture.env.OCC_DEVELOPMENT_STATE_DIRECTORY;
  fixture.env.TMPDIR = fixture.directory;
  const directory = join(fixture.directory, "openclaw-development");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "state.json"), "{", { mode: 0o600 });

  // A present but invalid record must not fall back to stopping a Compose stack.
  const result = await runDevDown(fixture.env);
  assert.notEqual(result.status, 0);
  assert.ok(
    result.stderr.includes(
      `development state directory ${directory} exists but is not usable Kubernetes development state`,
    ),
    result.stderr,
  );
  assert.match(result.stderr, /occ dev down stopped nothing/);
  assert.equal(await readFile(join(directory, "state.json"), "utf8"), "{");
  const commands = await readLifecycleInvocations(fixture.env.SAFETY_LOG);
  assert.equal(
    commands.some((entry) => entry.args.includes("down") || entry.command === "k3d"),
    false,
  );
});

test("development cleanup with Compose options keeps the Docker profile", async (t) => {
  const fixture = await createFixture(t);
  await prepareLifecycleCommands(fixture);
  delete fixture.env.OCC_DEVELOPMENT_COMPUTE_DRIVER;
  delete fixture.env.OCC_DEVELOPMENT_CONTROL_PLANE;
  delete fixture.env.OCC_DEVELOPMENT_SANDBOX_DRIVER;
  delete fixture.env.OCC_DEVELOPMENT_STATE_DIRECTORY;
  fixture.env.TMPDIR = fixture.directory;
  // Even a present default state directory does not redirect explicit Compose options.
  const directory = join(fixture.directory, "openclaw-development");
  await mkdir(directory, { mode: 0o700 });

  const result = await runCommand(fixture.cli, ["dev", "down", "--", ...composeOptions(fixture)], {
    cwd: fixture.fixtureRepository,
    env: fixture.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Stopped Docker-compatible development stack\.$/m);
  const commands = await readLifecycleInvocations(fixture.env.SAFETY_LOG);
  assert.ok(commands.some((entry) => entry.command === "docker" && entry.args.includes("down")));
  assert.equal(
    commands.some((entry) => entry.command === "k3d"),
    false,
  );
});

test("development cleanup treats a Kubernetes control plane without a Compute selection as Kubernetes", async (t) => {
  const fixture = await createFixture(t);
  await prepareLifecycleCommands(fixture);
  delete fixture.env.OCC_DEVELOPMENT_COMPUTE_DRIVER;
  fixture.env.OCC_DEVELOPMENT_CONTROL_PLANE = "kubernetes";

  // The Kubernetes control plane only runs on Kubernetes Compute, so it must
  // never stop an unrelated Compose stack; without recorded state it stops nothing.
  const result = await runDevDown(fixture.env);
  assert.notEqual(result.status, 0);
  assert.ok(
    result.stderr.includes(
      `no recorded Kubernetes development state in ${fixture.env.OCC_DEVELOPMENT_STATE_DIRECTORY}`,
    ),
    result.stderr,
  );
  const commands = await readLifecycleInvocations(fixture.env.SAFETY_LOG);
  assert.equal(
    commands.some((entry) => entry.args.includes("down")),
    false,
  );
});
