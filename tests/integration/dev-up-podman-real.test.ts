import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { availablePort } from "../helpers/available-port.ts";
import {
  createQaInstallation,
  launcherEnvironment,
  prepareQaBundledPresets,
  prepareQaConsoleTheme,
} from "../helpers/qa-installation.mjs";

const execute = promisify(execFile);
const repository = resolve(import.meta.dirname, "../..");
const { loadYaml } = createRequire(new URL("../../apps/controller/package.json", import.meta.url))(
  "@kubernetes/client-node",
);

for (const [scenario, command] of [
  ["failed initialization", "exit 42"],
  ["blocked initialization", "sleep 300"],
  ["cancelled build", "exit 0"],
]) {
  test(
    `Podman dev-up bounds ${scenario} and removes only its owned resources`,
    {
      skip: process.env.OCC_TEST_DEV_UP_PODMAN_REAL !== "1",
      // Allow two cold pulls, launcher startup/rollback, inventory and cleanup. Three
      // cases plus the 20-minute routing case fit the CI runner's 60-minute file limit.
      timeout: 12 * 60_000,
    },
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "oce-podman-failure-"));
      const stateDirectory = join(root, "state");
      const project = `occ-dev-failure-${randomUUID().slice(0, 8)}`;
      const ports = new Set<number>();
      while (ports.size < 4) {
        ports.add(await availablePort());
      }
      const [apiPort, postgresPort, browserPort, kubePort] = [...ports];
      const env = {
        ...launcherEnvironment(),
        PODMAN_COMPOSE_PROVIDER: "podman-compose",
        // This provider setting overrides the saved model unless the launcher pins the CLI flag.
        ...(scenario === "failed initialization" ? { PODMAN_COMPOSE_IN_POD: "true" } : {}),
        OCC_DEVELOPMENT_CONTAINER_ENGINE: "podman",
        OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
        OCC_DEVELOPMENT_CONTROL_PLANE: "compose",
        OCC_DEVELOPMENT_SANDBOX_DRIVER: "openshell",
        OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
        OCC_DEVELOPMENT_COMPOSE_PROJECT: project,
        OCC_DEVELOPMENT_KUBERNETES_CLUSTER: project,
        OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubePort),
        OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
        OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "30",
        OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR:
          process.env.OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR ?? "172.30.41.0/24",
        OPENCLAW_DEV_PORT: String(apiPort),
        OCC_POSTGRES_PORT: String(postgresPort),
      };
      const run = (command: string, args: string[], timeout = 60_000) =>
        execute(command, args, { cwd: repository, env, timeout, maxBuffer: 8 * 1024 * 1024 });
      const exists = async (path: string) =>
        stat(path).then(
          () => true,
          () => false,
        );
      const sentinel = `${project}-unrelated`;
      let stopLauncher = async () => {};
      await run("podman", [
        "volume",
        "create",
        "--label",
        `com.docker.compose.project=${project}-other`,
        "--label",
        `io.podman.compose.project=${project}-other`,
        sentinel,
      ]);
      t.after(async () => {
        try {
          await stopLauncher();
          if (await exists(stateDirectory)) {
            await run(join(repository, "scripts/dev-down"), [], 60_000);
          }
          await rm(root, { recursive: true });
        } finally {
          await run("podman", ["volume", "rm", sentinel]);
        }
      });

      const postgres = loadYaml(await readFile(join(repository, "compose.postgres.yaml"), "utf8"));
      const image = postgres.services.postgres.image;
      // Before migration can start, the launcher runs Node in the bootstrap image
      // to identify its non-root credential reader and assign private mount copies.
      const bootstrapImage = process.env.NODE_BASE_IMAGE || "docker.io/library/node:24-bookworm";
      for (const reference of [image, bootstrapImage]) {
        try {
          await run("podman", ["image", "exists", reference]);
        } catch (error) {
          // Only exit 1 means absent. A storage or connection error must fail the test.
          if (
            !(error instanceof Error && "code" in error && error.code === 1) ||
            ("killed" in error && error.killed)
          ) {
            throw error;
          }
          await run("podman", ["pull", reference], 90_000);
        }
      }
      const override = join(root, "failure.yaml");
      const markerDirectory = join(root, "migration");
      const buildDirectory = join(root, "build");
      await mkdir(markerDirectory, { mode: 0o700 });
      if (scenario === "cancelled build") {
        // A unique, real build step stays busy long enough to inspect and cancel
        // the actual Podman -> provider -> engine-client process tree.
        // Keep generated bootstrap credentials out of the remote build context.
        await mkdir(buildDirectory, { mode: 0o700 });
        await writeFile(
          join(buildDirectory, "Containerfile"),
          `FROM ${image} AS development\nRUN echo ${project}-building; sleep 35\n`,
        );
      }
      const migration =
        scenario === "cancelled build"
          ? `    image: localhost/${project}:cancelled
    build:
      context: ${buildDirectory}
      dockerfile: Containerfile`
          : `    build: !reset null
    image: ${image}
    entrypoint: ["/bin/sh", "-c"]
    command: ["touch /proof/started; ${command}"]
    volumes:
      - "${markerDirectory}:/proof:Z"`;
      await writeFile(
        override,
        `services:
  migrate:
${migration}
  bootstrap:
    build: !reset null
    image: ${bootstrapImage}
    user: "1000:1000"
    entrypoint: ["/bin/sh", "-c"]
    command: ["exit 0"]
`,
        { mode: 0o600 },
      );
      const started = Date.now();
      let failed = false;
      if (scenario === "cancelled build") {
        const child = spawn(join(repository, "scripts/dev-up"), ["--", "-f", override], {
          cwd: repository,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.on("data", (data) => (output += data));
        child.stderr.on("data", (data) => (output += data));
        const closed = new Promise<number | null>((resolve, reject) => {
          child.once("error", reject);
          child.once("close", resolve);
        });
        stopLauncher = async () => {
          child.kill("SIGTERM");
          await Promise.race([
            closed,
            delay(60_000, undefined, { ref: false }).then(() => {
              throw new Error("test cleanup could not join the launcher; retaining state");
            }),
          ]);
        };
        while (!output.includes(`${project}-building`)) {
          assert.equal(child.exitCode, null, "launcher exited before the delayed build");
          assert.ok(Date.now() - started < 60_000, "real build did not start");
          await delay(100);
        }
        const buildStarted = Date.now();
        const inventory = await run("ps", ["-eo", "pid=,ppid=,comm="]);
        const processes = inventory.stdout
          .trim()
          .split("\n")
          .map((line) => {
            const [pid, parent, command] = line.trim().split(/\s+/);
            return { pid: Number(pid), parent: Number(parent), command: command ?? "" };
          });
        const owned = new Set([child.pid]);
        let descendants = processes.filter((entry) => owned.has(entry.parent));
        while (descendants.some((entry) => !owned.has(entry.pid))) {
          descendants.forEach((entry) => owned.add(entry.pid));
          descendants = processes.filter((entry) => owned.has(entry.parent));
        }
        assert.ok(descendants.some((entry) => entry.command.includes("podman-compose")));
        assert.ok(descendants.filter((entry) => entry.command === "podman").length >= 2);
        child.kill("SIGTERM");
        const code = await Promise.race([
          closed,
          delay(20_000).then(() => {
            throw new Error("cancelled launcher did not exit");
          }),
        ]);
        assert.equal(typeof code, "number", "launcher must finish its own rollback");
        assert.notEqual(code, 0);
        for (const entry of descendants) {
          assert.throws(() => process.kill(entry.pid, 0), { code: "ESRCH" });
        }
        // Check after the original build window too: surviving providers used
        // to resume startup and recreate resources after rollback discarded state.
        await delay(Math.max(0, 36_000 - (Date.now() - buildStarted)));
        failed = true;
      } else {
        try {
          await run(join(repository, "scripts/dev-up"), ["--", "-f", override], 100_000);
        } catch (error) {
          // Do not expose the captured Compose output or environment on assertion
          // failure. The resource observations below establish actual rollback.
          assert.ok(
            error instanceof Error && "code" in error && "stdout" in error && "stderr" in error,
          );
          assert.equal(typeof error.code, "number", "launcher must exit, not hit the test timeout");
          assert.ok(/Starting the Compose database/.test(String(error.stdout)), "database startup");
          if (scenario === "blocked initialization") {
            assert.ok(/context deadline exceeded/.test(String(error.stderr)), "startup deadline");
          } else {
            assert.ok(/\bmigrate exited with 42\b/.test(String(error.stderr)), "migration exit 42");
          }
          failed = true;
        }
      }
      assert.ok(failed, "failed initialization must not report a ready stack");
      if (scenario !== "cancelled build") {
        assert.ok(
          await exists(join(markerDirectory, "started")),
          "real migration process must run",
        );
      }
      assert.ok(Date.now() - started < 95_000, "provider dependency waits must be bounded");
      assert.equal(
        await exists(stateDirectory),
        false,
        "successful rollback removes recovery state",
      );
      const inventoryTimeout = 15_000;
      for (const kind of ["container", "volume", "network"]) {
        const args = [kind, "ls", "--quiet"];
        if (kind === "container") {
          args.push("--all");
        }
        for (const prefix of ["com.docker.compose", "io.podman.compose"]) {
          const result = await run(
            "podman",
            [...args, "--filter", `label=${prefix}.project=${project}`],
            inventoryTimeout,
          );
          assert.equal(result.stdout.trim(), "", `owned ${kind} remains after rollback`);
        }
      }
      const pods = await run(
        "podman",
        ["pod", "ls", "--quiet", "--filter", `name=^pod_${project}$`],
        inventoryTimeout,
      );
      assert.equal(pods.stdout.trim(), "", "provider must not leave an unowned Pod");
      await run("podman", ["volume", "inspect", sentinel], inventoryTimeout);
    },
  );
}

test(
  "Podman QA reaches private Envoy from fixture-pinned addresses after theme and Preset preparation",
  { skip: process.env.OCC_TEST_DEV_UP_PODMAN_REAL !== "1", timeout: 1_200_000 },
  async (t) => {
    assert.equal(process.env.OCC_TEST_QA_CONTAINER_ENGINE, "podman");
    assert.equal(process.env.OCC_TEST_QA_SANDBOX_DRIVER, "openshell");
    const artifacts = await mkdtemp(join(tmpdir(), "oce-podman-routing-"));
    const f = await createQaInstallation(t, "compose", artifacts, { repositoryInputs: false });
    t.after(async () => {
      await f.resources.close();
      await rm(f.directory, { recursive: true });
      await rm(artifacts, { recursive: true });
    });
    const configuration = loadYaml(
      await readFile(join(f.stateDirectory, "installation.yaml"), "utf8"),
    );
    const routing = configuration.drivers.compute.configuration.gatewayRouting;
    const probe = async () => {
      const id = (
        await f.run("podman", [
          "ps",
          "--quiet",
          "--filter",
          `label=com.docker.compose.project=${f.cluster}`,
          "--filter",
          "label=com.docker.compose.service=controller",
        ])
      ).trim();
      assert.equal(id.split(/\s+/).filter(Boolean).length, 1);
      // Check the provider that actually created the controller and its Pod membership.
      const provider = await f.run("podman", [
        "inspect",
        "--format",
        '{{index .Config.Labels "io.podman.compose.version"}} {{json .Pod}}',
        id,
      ]);
      assert.match(provider.trim(), /^\d+\.\d+\.\d+\S* ""$/, "podman-compose outside a Pod");
      // A TLS-verified 404 from Envoy proves the actual private network path.
      // No Agent route exists yet, and no model credential is needed.
      const status = await f.run(
        "podman",
        [
          "exec",
          id,
          "node",
          "-e",
          `
          const fs = require('node:fs');
          const https = require('node:https');
          const request = https.get({
            hostname: process.argv[1], port: Number(process.argv[2]), path: '/',
            ca: fs.readFileSync('/run/openclaw-development/gateway-ca.crt'),
            headers: { 'x-api-key': fs.readFileSync('/run/openclaw-development/gateway-api-key', 'utf8').trim() }
          }, response => {
            response.resume();
            response.on('end', () => process.stdout.write(String(response.statusCode)));
          });
          request.setTimeout(10000, () => request.destroy(new Error('private gateway timed out')));
          request.on('error', () => { process.stderr.write('private gateway unreachable'); process.exitCode = 1; });
        `,
          routing.hostname,
          String(routing.endpointPort),
        ],
        { timeout: 15_000 },
      );
      assert.equal(status, "404");
      return id;
    };
    const original = await probe();
    // Model-ui QA makes these same reconfigurations. The fixture pins the
    // admitted addresses; this checks the real Envoy path with those addresses,
    // not recovery after Podman assigns a new IP outside the exact source policy.
    // The fixture invokes Compose itself after the launcher process has exited.
    Object.assign(f.env, { PODMAN_COMPOSE_IN_POD: "true" });
    await prepareQaConsoleTheme(f);
    const themed = await probe();
    assert.notEqual(themed, original, "theme preparation must recreate the controller");
    const presets = await prepareQaBundledPresets(f);
    assert.ok(presets.some(({ name }: { name: string }) => name === "Standard Codex"));
    assert.notEqual(await probe(), themed, "Preset preparation must recreate the controller");
  },
);
