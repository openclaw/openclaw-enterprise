import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { writeCommand } from "../helpers/fake-commands.ts";
import * as socketFixture from "../helpers/socket-directory.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { preparedState, repositoryRoot, runLauncher } from "./k3d-launcher-fixture.ts";

const execute = promisify(execFile);
const {
  socketDirectory,
}: {
  socketDirectory(owner: Pick<TestContext, "after">, prefix: string): Promise<string>;
} = socketFixture;

async function listenUnixSocket(context: TestContext, name: string): Promise<string> {
  const server = createServer();
  context.after(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));
  const socket = join(await socketDirectory(context, "oce-k3d-engine-sock-"), name);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(socket, resolvePromise);
  });
  return socket;
}

function listenPodmanSocket(context: TestContext): Promise<string> {
  return listenUnixSocket(context, "podman.sock");
}

export function registerLauncherDispatchCases() {
  for (const engine of ["podman", "docker"] as const) {
    test(`${engine} k3d launcher selects the dedicated Codex routing integration`, async (context) => {
      await runLauncher(context, engine, ["test"]);
    });
  }

  test("k3d test selects the dedicated native OpenClaw integration", async (context) => {
    await runLauncher(context, "podman", ["test", "--harness", "openclaw"]);
  });

  test("k3d pulls every pinned Node build base before offline image preparation", async (context) => {
    const runtimeRecipe = await readFile(join(repositoryRoot, "deploy/runtime/Dockerfile"), "utf8");
    const expected = Array.from(
      runtimeRecipe.matchAll(/^ARG NODE(?:_RUNTIME)?_BASE_IMAGE=(.+)$/gmu),
      ([, image]) => image,
    );
    const pulled = await runLauncher(context, "docker", ["test"], { missingBaseImages: true });
    assert.deepEqual(pulled, expected);
  });

  test("k3d rejects an unsupported Harness option", async (context) => {
    await assert.rejects(
      runLauncher(context, "docker", ["demo", "--harness", "other"]),
      /--harness must be codex or openclaw/,
    );
  });

  test("Linux Podman uses its native API socket", async (context) => {
    await runLauncher(context, "podman", ["test"], { platform: "Linux" });
  });

  test("macOS Podman uses CONTAINER_HOST when the default Machine socket is unavailable", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-container-host-");
    const bin = join(root, "bin");
    const state = join(root, "state");
    await mkdir(bin);
    const socket = await listenPodmanSocket(context);
    const calls = join(root, "podman-calls");
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = machine ] && [ "$2" = inspect ]; then printf 'inspect\\n' >> '${calls}'; exit 1; fi
if [ "$1" = ps ]; then printf 'DOCKER_HOST=%s CONTAINER_HOST=%s\\n' "\${DOCKER_HOST:-}" "\${CONTAINER_HOST:-}" >> '${calls}'; exit 0; fi
exit 0
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    const endpoint = `unix://${socket}`;
    const baseEnv = {
      ...process.env,
      DOCKER_HOST: "",
      DOCKER_SOCK: "",
      CONTAINER_HOST: endpoint,
      CONTAINER_CONNECTION: "",
      OCC_K3D_CONTAINER_ENGINE: "podman",
      OCC_K3D_PODMAN_SOCKET: "",
      OCC_K3D_STATE_DIR: state,
      PATH: `${bin}:/usr/bin:/bin`,
    };

    const fresh = await execute("scripts/k3d", ["info"], { env: baseEnv });
    assert.equal(fresh.stderr, "");
    assert.match(fresh.stdout, /Engine:\s+Podman/);
    assert.match(fresh.stdout, /Prepared state:\s+not prepared/);
    await assert.rejects(readFile(calls, "utf8"), { code: "ENOENT" });

    await mkdir(state, { recursive: true });
    const journalPath = join(state, "state.json");
    // A local launch records ownership, the checkout, and the selected endpoint.
    await writeFile(
      journalPath,
      `${JSON.stringify({
        ...preparedState(repositoryRoot, 1, "openclaw-ci-test", "gateway-routing", endpoint),
        statePath: journalPath,
        createdAt: "2026-12-12T00:00:00.000Z",
      })}\n`,
    );
    await execute("scripts/k3d", ["info"], { env: baseEnv });
    const seenEndpoint = `DOCKER_HOST=${endpoint} CONTAINER_HOST=${endpoint}\n`;
    assert.equal(await readFile(calls, "utf8"), seenEndpoint + seenEndpoint);

    // A selected socket that is gone must fail by name. Machine discovery must
    // not replace it, including when no engine was requested.
    const missing = join(root, "missing.sock");
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        env: {
          ...baseEnv,
          CONTAINER_HOST: `unix://${missing}`,
          OCC_K3D_CONTAINER_ENGINE: "",
          OCC_K3D_STATE_DIR: join(root, "missing-state"),
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && "stderr" in error);
        assert.equal(error.code, 1);
        assert.equal(typeof error.stderr, "string");
        assert.ok(
          (error.stderr as string).includes(`the selected Podman socket ${missing} is not present`),
        );
        return true;
      },
    );
    assert.equal(await readFile(calls, "utf8"), seenEndpoint + seenEndpoint);

    // A named connection overrides CONTAINER_HOST, so Machine discovery still runs.
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        env: { ...baseEnv, CONTAINER_CONNECTION: "other-machine" },
      }),
      {
        code: 1,
        stderr: /Podman API socket and podman-compose must be running and available/,
      },
    );
    assert.match(await readFile(calls, "utf8"), /inspect/);
  });

  test("bare macOS down keeps the Podman engine when the socket path does not contain podman", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-engine-down-");
    const bin = join(root, "bin");
    const stateHome = join(root, "state-home");
    const journalDir = join(stateHome, "openclaw-enterprise", "k3d-podman-codex");
    await mkdir(bin);
    await mkdir(journalDir, { recursive: true });
    const socket = await listenUnixSocket(context, "engine.sock");
    assert.equal(socket.toLowerCase().includes("podman"), false);
    const endpoint = `unix://${socket}`;
    const journalPath = join(journalDir, "state.json");
    await writeFile(
      journalPath,
      `${JSON.stringify({
        ...preparedState(repositoryRoot, 1, "openclaw-ci-test", "gateway-routing", endpoint),
        statePath: journalPath,
        createdAt: "2026-12-12T00:00:00.000Z",
      })}\n`,
    );
    const dockerCalls = join(root, "docker-calls");
    const engineSeen = join(root, "engine-seen");
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = machine ] && [ "$2" = inspect ]; then exit 1; fi
exit 0
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(bin, "docker", `printf 'docker\\n' >> '${dockerCalls}'\nexit 0\n`);
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(
      bin,
      "node",
      `if [ "$1" = -e ]; then exec '${process.execPath}' "$@"; fi
if [ "$1" = scripts/ci/cleanup.ts ]; then
  printf 'args=%s\\nengine=%s\\nconnection=%s\\ndocker_host=%s\\ncontainer_host=%s\\n' "$*" "\${OCC_K3D_CONTAINER_ENGINE:-}" "\${CONTAINER_CONNECTION:-}" "\${DOCKER_HOST:-}" "\${CONTAINER_HOST:-}" > '${engineSeen}'
  exit 0
fi
exec '${process.execPath}' "$@"
`,
    );
    const result = await execute("scripts/k3d", ["down"], {
      env: {
        ...process.env,
        DOCKER_HOST: "",
        DOCKER_SOCK: "",
        CONTAINER_HOST: "",
        CONTAINER_CONNECTION: "engine-b",
        OCC_K3D_CONTAINER_ENGINE: "",
        OCC_K3D_PODMAN_SOCKET: socket,
        OCC_K3D_STATE_DIR: "",
        XDG_STATE_HOME: stateHome,
        PATH: `${bin}:/usr/bin:/bin`,
      },
    });
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /Podman-backed k3d environment removed/);
    assert.equal(
      await readFile(engineSeen, "utf8"),
      `args=scripts/ci/cleanup.ts --state ${journalPath}\nengine=podman\nconnection=\ndocker_host=${endpoint}\ncontainer_host=${endpoint}\n`,
    );
    assert.match(await readFile(journalPath, "utf8"), /gateway-routing/);
    await assert.rejects(readFile(dockerCalls, "utf8"), { code: "ENOENT" });
  });

  test("Linux Podman clears an inherited named connection", async (context) => {
    // A named Podman connection overrides CONTAINER_HOST, so an inherited
    // selector would route the CLI and the preflight probe to another service
    // while k3d uses the pinned socket.
    await runLauncher(context, "podman", ["test"], {
      platform: "Linux",
      inheritedConnection: "remote-machine",
    });
  });

  test("k3d rejects podman-docker shims instead of treating them as Docker", async (context) => {
    const shims: readonly [string, string][] = [
      [
        "podman version string",
        `if [ "$1" = --version ]; then printf 'podman version 5.4.0\\n'; exit 0; fi
if [ "$1" = info ]; then exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
exit 1
`,
      ],
      [
        "Podman Engine in Server.Components",
        `if [ "$1" = --version ]; then printf 'Docker version 27.0.0\\n'; exit 0; fi
if [ "$1" = version ] && [ "$3" = '{{.Server.Platform.Name}}' ]; then printf 'linux/amd64/fedora-40\\n'; exit 0; fi
if [ "$1" = version ] && [ "$3" = '{{json .Server}}' ]; then printf '{"Platform":{"Name":"linux/amd64/fedora-40"},"Components":[{"Name":"Engine"},{"Name":"Podman Engine"}]}\\n'; exit 0; fi
if [ "$1" = info ]; then exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
exit 1
`,
      ],
      [
        "Emulate Docker CLI banner on docker info",
        `if [ "$1" = info ]; then printf 'Emulate Docker CLI using podman.\\n' >&2; exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
exit 1
`,
      ],
    ];
    for (const [label, script] of shims) {
      await context.test(label, async () => {
        const root = await temporaryDirectory(context, "oce-k3d-shim-");
        const bin = join(root, "bin");
        await mkdir(bin);
        await writeCommand(bin, "docker", script);
        await writeCommand(bin, "podman", "exit 1\n");
        await writeCommand(bin, "k3d", "exit 0\n");
        await writeCommand(bin, "kubectl", "exit 0\n");
        await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);

        for (const [engineEnv, expectedError] of [
          ["docker", /Docker and Docker Compose must be running and available/],
          ["", /no running Podman API socket or Docker daemon was detected/],
        ] as const) {
          await assert.rejects(
            execute("scripts/k3d", ["info"], {
              env: {
                ...process.env,
                DOCKER_HOST: "",
                OCC_K3D_CONTAINER_ENGINE: engineEnv,
                OCC_K3D_PODMAN_SOCKET: "",
                OCC_K3D_STATE_DIR: join(root, "state"),
                PATH: `${bin}:/usr/bin:/bin`,
              },
            }),
            { code: 1, stderr: expectedError },
          );
        }
      });
    }
  });

  test("auto engine selection falls back to Docker when Podman preflight fails, while explicit Podman fails hard", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-fallback-");
    const bin = join(root, "bin");
    await mkdir(bin);
    const socket = await listenPodmanSocket(context);
    await writeCommand(bin, "uname", "printf 'Linux\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = info ] && [ "$2" = --format ]; then printf '%s\\n' '${socket}'; exit 0; fi
if [ "$*" = info ]; then exit 1; fi
exit 1
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    const dockerEnvLog = join(root, "docker-env.txt");
    await writeCommand(
      bin,
      "docker",
      `if [ "$1" = --version ]; then printf 'Docker version 27.0.0\\n'; exit 0; fi
if [ "$1" = info ]; then
  printf 'DOCKER_HOST=%s|DOCKER_SOCK=%s|CONTAINER_HOST=%s|CONTAINER_CONNECTION=%s\\n' "\${DOCKER_HOST:-}" "\${DOCKER_SOCK:-}" "\${CONTAINER_HOST:-}" "\${CONTAINER_CONNECTION:-}" > '${dockerEnvLog}'
  exit 0
fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
if [ "$1" = ps ]; then exit 0; fi
exit 1
`,
    );
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);

    const baseEnv = {
      ...process.env,
      DOCKER_HOST: "",
      DOCKER_SOCK: "",
      CONTAINER_HOST: "",
      CONTAINER_CONNECTION: "keep-me",
      OCC_K3D_PODMAN_SOCKET: "",
      OCC_K3D_STATE_DIR: join(root, "state"),
      PATH: `${bin}:/usr/bin:/bin`,
    };

    const { stdout } = await execute("scripts/k3d", ["info"], {
      env: { ...baseEnv, OCC_K3D_CONTAINER_ENGINE: "" },
    });
    assert.match(stdout, /Engine:\s+Docker/);
    assert.equal(
      await readFile(dockerEnvLog, "utf8"),
      "DOCKER_HOST=|DOCKER_SOCK=|CONTAINER_HOST=|CONTAINER_CONNECTION=keep-me\n",
    );

    // Explicit Podman selection must still fail hard with the preflight diagnostic.
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        env: { ...baseEnv, OCC_K3D_CONTAINER_ENGINE: "podman" },
      }),
      { code: 1, stderr: /Podman socket .* is present but not answering/ },
    );

    // Explicit socket selection must also fail hard instead of falling back to Docker.
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        env: { ...baseEnv, OCC_K3D_CONTAINER_ENGINE: "", OCC_K3D_PODMAN_SOCKET: socket },
      }),
      { code: 1, stderr: /Podman socket .* is present but not answering/ },
    );

    // Without Docker, auto selection surfaces the Podman preflight remediation.
    const noDockerBin = join(root, "no-docker-bin");
    await mkdir(noDockerBin);
    await writeCommand(noDockerBin, "uname", "printf 'Linux\\n'\n");
    await writeCommand(
      noDockerBin,
      "podman",
      `if [ "$1" = info ] && [ "$2" = --format ]; then printf '%s\\n' '${socket}'; exit 0; fi
exit 1
`,
    );
    await writeCommand(noDockerBin, "docker", "exit 1\n");
    await writeCommand(noDockerBin, "podman-compose", "exit 0\n");
    await writeCommand(noDockerBin, "k3d", "exit 0\n");
    await writeCommand(noDockerBin, "kubectl", "exit 0\n");
    await writeCommand(noDockerBin, "node", `exec '${process.execPath}' "$@"\n`);
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        env: { ...baseEnv, OCC_K3D_CONTAINER_ENGINE: "", PATH: `${noDockerBin}:/usr/bin:/bin` },
      }),
      { code: 1, stderr: /Podman socket .* is present but not answering/ },
    );
  });

  test("Linux auto-selection uses Docker when CONTAINER_HOST names a stopped Podman socket", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-stale-host-");
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeCommand(bin, "uname", "printf 'Linux\\n'\n");
    await writeCommand(bin, "podman", "exit 1\n");
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(
      bin,
      "docker",
      `if [ "$1" = --version ]; then printf 'Docker version 27.0.0\\n'; exit 0; fi
if [ "$1" = info ]; then exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
if [ "$1" = ps ]; then exit 0; fi
exit 1
`,
    );
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    const stopped = join(root, "stopped.sock");
    const { stdout } = await execute("scripts/k3d", ["info"], {
      env: {
        ...process.env,
        DOCKER_HOST: "",
        DOCKER_SOCK: "",
        CONTAINER_HOST: `unix://${stopped}`,
        CONTAINER_CONNECTION: "",
        OCC_K3D_CONTAINER_ENGINE: "",
        OCC_K3D_PODMAN_SOCKET: "",
        OCC_K3D_STATE_DIR: join(root, "state"),
        PATH: `${bin}:/usr/bin:/bin`,
      },
    });
    assert.match(stdout, /Engine:\s+Docker/);
  });

  test("macOS rejects a CONTAINER_HOST socket that does not answer", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-dead-host-");
    const bin = join(root, "bin");
    await mkdir(bin);
    const socket = await listenPodmanSocket(context);
    const calls = join(root, "podman-calls");
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = machine ] && [ "$2" = inspect ]; then printf 'inspect\\n' >> '${calls}'; printf '%s\\n' '/ignored/machine.sock'; exit 0; fi
if [ "$*" = info ]; then exit 1; fi
exit 1
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(
      bin,
      "docker",
      `if [ "$1" = --version ]; then printf 'Docker version 27.0.0\\n'; exit 0; fi
if [ "$1" = info ]; then exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
exit 0
`,
    );
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        env: {
          ...process.env,
          DOCKER_HOST: "",
          CONTAINER_HOST: `unix://${socket}`,
          CONTAINER_CONNECTION: "",
          OCC_K3D_CONTAINER_ENGINE: "podman",
          OCC_K3D_PODMAN_SOCKET: "",
          OCC_K3D_STATE_DIR: join(root, "state"),
          PATH: `${bin}:/usr/bin:/bin`,
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && "stderr" in error);
        assert.equal(error.code, 1);
        assert.equal(typeof error.stderr, "string");
        assert.ok(
          (error.stderr as string).includes(
            `the selected Podman socket ${socket} is present but not answering`,
          ),
        );
        return true;
      },
    );
    await assert.rejects(readFile(calls, "utf8"), { code: "ENOENT" });
  });

  test("macOS bounds a stalled Podman probe", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-stalled-probe-");
    const bin = join(root, "bin");
    await mkdir(bin);
    const socket = await listenPodmanSocket(context);
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = machine ] && [ "$2" = inspect ]; then printf '%s\\n' '${socket}'; exit 0; fi
if [ "$*" = info ]; then sleep 30; exit 0; fi
exit 1
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(
      bin,
      "docker",
      `if [ "$1" = --version ]; then printf 'Docker version 27.0.0\\n'; exit 0; fi
if [ "$1" = info ]; then exit 0; fi
if [ "$1" = compose ] && [ "$2" = version ]; then exit 0; fi
exit 0
`,
    );
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    const baseEnv = {
      ...process.env,
      DOCKER_HOST: "",
      DOCKER_SOCK: "",
      CONTAINER_HOST: "",
      CONTAINER_CONNECTION: "",
      OCC_K3D_PODMAN_SOCKET: "",
      OCC_K3D_STATE_DIR: join(root, "state"),
      PATH: `${bin}:/usr/bin:/bin`,
    };
    const probeLimitMs = 8_000;

    const started = Date.now();
    await assert.rejects(
      execute("scripts/k3d", ["info"], {
        timeout: probeLimitMs,
        env: {
          ...baseEnv,
          CONTAINER_HOST: `unix://${socket}`,
          OCC_K3D_CONTAINER_ENGINE: "podman",
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error && "stderr" in error);
        assert.equal(error.code, 1);
        assert.equal(typeof error.stderr, "string");
        assert.ok(
          (error.stderr as string).includes(
            `the selected Podman socket ${socket} is present but not answering`,
          ),
        );
        return true;
      },
    );
    assert.ok(Date.now() - started < probeLimitMs);

    const fallbackStarted = Date.now();
    const fallback = await execute("scripts/k3d", ["info"], {
      timeout: probeLimitMs,
      env: { ...baseEnv, OCC_K3D_CONTAINER_ENGINE: "" },
    });
    assert.match(fallback.stdout, /Engine:\s+Docker/);
    assert.ok(Date.now() - fallbackStarted < probeLimitMs);
  });

  test("macOS Podman commands use the DOCKER_HOST socket when CONTAINER_HOST differs", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-two-sockets-");
    const bin = join(root, "bin");
    const state = join(root, "state");
    await mkdir(bin);
    await mkdir(state);
    const selected = await listenUnixSocket(context, "engine-a.sock");
    const other = await listenUnixSocket(context, "engine-b.sock");
    const endpoint = `unix://${selected}`;
    const calls = join(root, "podman-calls");
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = ps ]; then printf 'DOCKER_HOST=%s CONTAINER_HOST=%s\\n' "\${DOCKER_HOST:-}" "\${CONTAINER_HOST:-}" >> '${calls}'; exit 0; fi
exit 0
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    const journalPath = join(state, "state.json");
    await writeFile(
      journalPath,
      `${JSON.stringify({
        ...preparedState(repositoryRoot, 1, "openclaw-ci-test", "gateway-routing", endpoint),
        statePath: journalPath,
        createdAt: "2026-12-12T00:00:00.000Z",
      })}\n`,
    );
    await execute("scripts/k3d", ["info"], {
      env: {
        ...process.env,
        DOCKER_HOST: endpoint,
        CONTAINER_HOST: `unix://${other}`,
        CONTAINER_CONNECTION: "",
        OCC_K3D_CONTAINER_ENGINE: "podman",
        OCC_K3D_PODMAN_SOCKET: "",
        OCC_K3D_STATE_DIR: state,
        PATH: `${bin}:/usr/bin:/bin`,
      },
    });
    const seen = `DOCKER_HOST=${endpoint} CONTAINER_HOST=${endpoint}\n`;
    assert.equal(await readFile(calls, "utf8"), seen + seen);
  });

  test("macOS Podman clears a named connection that disagrees with the pinned socket", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-named-connection-");
    const bin = join(root, "bin");
    const state = join(root, "state");
    await mkdir(bin);
    await mkdir(state);
    const socket = await listenUnixSocket(context, "engine-a.sock");
    const endpoint = `unix://${socket}`;
    const calls = join(root, "podman-calls");
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(
      bin,
      "podman",
      `if [ "$1" = ps ]; then printf 'DOCKER_HOST=%s CONTAINER_HOST=%s CONTAINER_CONNECTION=%s\\n' "\${DOCKER_HOST:-}" "\${CONTAINER_HOST:-}" "\${CONTAINER_CONNECTION:-}" >> '${calls}'; exit 0; fi
exit 0
`,
    );
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    const journalPath = join(state, "state.json");
    await writeFile(
      journalPath,
      `${JSON.stringify({
        ...preparedState(repositoryRoot, 1, "openclaw-ci-test", "gateway-routing", endpoint),
        statePath: journalPath,
        createdAt: "2026-12-12T00:00:00.000Z",
      })}\n`,
    );
    await execute("scripts/k3d", ["info"], {
      env: {
        ...process.env,
        DOCKER_HOST: "",
        CONTAINER_HOST: "",
        CONTAINER_CONNECTION: "engine-b",
        OCC_K3D_CONTAINER_ENGINE: "podman",
        OCC_K3D_PODMAN_SOCKET: socket,
        OCC_K3D_STATE_DIR: state,
        PATH: `${bin}:/usr/bin:/bin`,
      },
    });
    const seen = `DOCKER_HOST=${endpoint} CONTAINER_HOST=${endpoint} CONTAINER_CONNECTION=\n`;
    assert.equal(await readFile(calls, "utf8"), seen + seen);
  });

  test("macOS get context reads saved state when the pinned socket is offline", async (context) => {
    const root = await temporaryDirectory(context, "oce-k3d-offline-get-");
    const bin = join(root, "bin");
    const state = join(root, "state");
    await mkdir(bin);
    await mkdir(state);
    const missing = join(root, "engine.sock");
    const endpoint = `unix://${missing}`;
    await writeCommand(bin, "uname", "printf 'Darwin\\n'\n");
    await writeCommand(bin, "podman", "exit 1\n");
    await writeCommand(bin, "podman-compose", "exit 0\n");
    await writeCommand(bin, "k3d", "exit 0\n");
    await writeCommand(bin, "kubectl", "exit 0\n");
    await writeCommand(bin, "node", `exec '${process.execPath}' "$@"\n`);
    const journalPath = join(state, "state.json");
    await writeFile(
      journalPath,
      `${JSON.stringify({
        ...preparedState(repositoryRoot, 1, "openclaw-ci-test", "gateway-routing", endpoint),
        statePath: journalPath,
        createdAt: "2026-12-12T00:00:00.000Z",
      })}\n`,
    );
    await writeFile(
      join(state, "env"),
      "OCC_TEST_KUBERNETES_KUBECONFIG=/private/demo/kubeconfig\nOCC_TEST_KUBERNETES_CONTEXT=k3d-demo\n",
    );
    const env = {
      ...process.env,
      DOCKER_HOST: endpoint,
      CONTAINER_HOST: "",
      CONTAINER_CONNECTION: "",
      OCC_K3D_CONTAINER_ENGINE: "podman",
      OCC_K3D_PODMAN_SOCKET: "",
      OCC_K3D_STATE_DIR: state,
      PATH: `${bin}:/usr/bin:/bin`,
    };
    const read = await execute("scripts/k3d", ["get", "context"], { env });
    assert.equal(read.stderr, "");
    assert.equal(read.stdout, "k3d-demo\n");
    await assert.rejects(execute("scripts/k3d", ["info"], { env }), {
      code: 1,
      stderr: new RegExp(`the selected Podman socket ${missing} is not present`),
    });
  });

  test("k3d rejects unknown flags and extra positional args with exit 2 and accepts --help after a subcommand", async () => {
    for (const helpArgs of [
      ["--help"],
      ["-h"],
      ["demo", "--help"],
      ["test", "-h"],
      ["info", "--help"],
    ]) {
      const { stdout, stderr } = await execute("scripts/k3d", helpArgs);
      assert.equal(stderr, "");
      assert.match(stdout, /^usage: \.\/scripts\/k3d /);
    }

    for (const [args, pattern] of [
      [["--unknown"], /k3d: unknown option '--unknown'/],
      [["demo", "--engine", "docker"], /k3d: unknown option '--engine'/],
      [["info", "-x"], /k3d: unknown option '-x'/],
      [["demo", "extra"], /k3d: unexpected argument 'extra' for 'demo'/],
      [["test", "extra"], /k3d: unexpected argument 'extra' for 'test'/],
      [["info", "extra"], /k3d: unexpected argument 'extra' for 'info'/],
      [["reset", "extra"], /k3d: unexpected argument 'extra' for 'reset'/],
      [["down", "extra"], /k3d: unexpected argument 'extra' for 'down'/],
      [["help", "extra"], /k3d: unexpected argument 'extra' for 'help'/],
      [["bogus"], /k3d: unknown command 'bogus'/],
    ] as const) {
      await assert.rejects(execute("scripts/k3d", [...args]), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal((error as { code?: unknown }).code, 2);
        const stderr = (error as { stderr?: unknown }).stderr;
        assert.equal(typeof stderr, "string");
        assert.match(stderr as string, pattern);
        assert.match(stderr as string, /usage: \.\/scripts\/k3d /);
        assert.equal((error as { stdout?: unknown }).stdout, "");
        return true;
      });
    }
  });
}
