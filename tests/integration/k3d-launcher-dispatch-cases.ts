import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  access,
  link,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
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

async function listenPodmanSocket(context: TestContext): Promise<string> {
  const server = createServer();
  context.after(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())));
  const socket = join(await socketDirectory(context, "oce-k3d-fallback-sock-"), "podman.sock");
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(socket, resolvePromise);
  });
  return socket;
}

async function cleanupFixture(context: TestContext, platform: "Darwin" | "Linux", socket: string) {
  const root = await temporaryDirectory(context, "oce-k3d-socket-cleanup-");
  const bin = join(root, "bin");
  const state = join(root, "openclaw-enterprise", "k3d-podman-codex");
  const journal = join(state, "state.json");
  const endpoint = `unix://${socket}`;
  const bytes = JSON.stringify({ ...preparedState(), containerEndpoint: endpoint });
  const log = join(root, "commands");
  const inspected = join(root, "inspected");
  await mkdir(bin);
  await mkdir(state, { recursive: true });
  await writeFile(journal, bytes);
  await writeFile(log, "");
  await writeCommand(bin, "uname", `echo ${platform}`);
  await writeCommand(bin, "podman-compose", "exit 0");
  await writeCommand(bin, "docker", `echo docker >> '${log}'; exit 91`);
  await writeCommand(bin, "k3d", "exit 91");
  await writeCommand(bin, "kubectl", "exit 91");
  await writeCommand(
    bin,
    "podman",
    `if [ "$1" = machine ] && [ "$2" = inspect ]; then cat '${inspected}'; exit $?; fi
if [ "$1" = info ] && [ "$2" = --format ]; then
  if [ "\${CONTAINER_CONNECTION:-}" = named ]; then echo '${socket}'; else cat '${inspected}'; fi
  exit $?
fi
[ "$*" = info ] || exit 90
printf 'probe %s\\n' "$CONTAINER_HOST" >> '${log}'`,
  );
  await writeCommand(
    bin,
    "node",
    `if [ "$1" = -e ]; then exec '${process.execPath}' "$@"; fi
[ "$1" = scripts/ci/cleanup.ts ] && [ "$2" = --state ] && [ "$3" = '${journal}' ] || exit 92
printf 'cleanup %s|%s|%s|%s\\n' "$DOCKER_HOST" "$CONTAINER_HOST" "$OCC_K3D_CONTAINER_ENDPOINT" "\${CONTAINER_CONNECTION:-}" >> '${log}'
rm "$3"`,
  );
  const down = (env: NodeJS.ProcessEnv) =>
    spawnSync("scripts/k3d", ["down"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...process.env,
        XDG_STATE_HOME: root,
        OCC_K3D_STATE_DIR: "",
        OCC_K3D_CONTAINER_ENGINE: "podman",
        CONTAINER_CONNECTION: "",
        DOCKER_HOST: "",
        CONTAINER_HOST: "",
        OCC_K3D_PODMAN_SOCKET: "",
        PATH: `${bin}:/usr/bin:/bin`,
        ...env,
      },
    });
  const expectRefusal = async (
    env: NodeJS.ProcessEnv,
    diagnostic = /cannot resolve the selected local Podman socket to a safe path/,
  ) => {
    const result = down(env);
    assert.equal(await readFile(log, "utf8"), "");
    assert.equal(await readFile(journal, "utf8"), bytes);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, diagnostic);
  };
  const expectCleanup = async (env: NodeJS.ProcessEnv) => {
    const result = down(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      await readFile(log, "utf8"),
      `probe ${endpoint}\nprobe ${endpoint}\ncleanup ${endpoint}|${endpoint}|${endpoint}|\n`,
    );
    await assert.rejects(access(journal), { code: "ENOENT" });
  };
  return { root, state, log, inspected, endpoint, down, expectRefusal, expectCleanup };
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

  test("macOS exports the selected Podman socket to both clients when simulated Machine discovery has no socket", async (context) => {
    await runLauncher(context, "podman", ["test"], { podmanHost: "forwarded" });
  });

  test("macOS exports the resolved socket and rejects a journal that records the alias", async (context) => {
    await runLauncher(context, "podman", ["test"], { podmanHost: "alias" });
    await assert.rejects(
      runLauncher(context, "podman", ["info"], { podmanHost: "alias" }),
      /prepared state belongs to the .*active\.sock container endpoint/,
    );
  });

  test("Linux bare down keeps the socket discovered through a named Podman connection", async (context) => {
    const selected = await listenPodmanSocket(context);
    const unnamed = await listenPodmanSocket(context);
    const f = await cleanupFixture(context, "Linux", selected);
    await writeFile(f.inspected, `${unnamed}\n`);
    const other = join(f.root, "openclaw-enterprise", "k3d-docker-codex");
    await mkdir(other);
    await writeFile(join(other, "state.json"), "untouched");
    await f.expectCleanup({ CONTAINER_CONNECTION: "named" });
    assert.equal(await readFile(join(other, "state.json"), "utf8"), "untouched");
  });

  test("macOS bare down refuses leftover markers without a forwarded Podman journal", async (context) => {
    const socket = await listenPodmanSocket(context);
    const f = await cleanupFixture(context, "Darwin", socket);
    const forwarded = { CONTAINER_HOST: f.endpoint };
    // Cleanup can remove the journal before the launcher removes its markers.
    await unlink(join(f.state, "state.json"));
    const empty = f.down(forwarded);
    assert.equal(empty.status, 0, empty.stderr);
    assert.match(empty.stdout, /environments are already down/);
    for (const marker of ["env", "ready", "reset", "demo.json"]) {
      const file = join(f.state, marker);
      if (marker === "demo.json") {
        await symlink("missing-demo", file);
      } else {
        await writeFile(file, "untouched");
      }
      const result = f.down(forwarded);
      assert.equal(result.status, 1, `${marker}: ${result.stdout} ${result.stderr}`);
      assert.match(result.stderr, /local state has no ownership journal/);
      assert.equal(
        marker === "demo.json" ? await readlink(file) : await readFile(file, "utf8"),
        marker === "demo.json" ? "missing-demo" : "untouched",
      );
      assert.doesNotMatch(await readFile(f.log, "utf8"), /^cleanup /m);
      await unlink(file);
    }
  });

  test("k3d copy refuses linked files that mix two demo directories", async (context) => {
    const f = await cleanupFixture(context, "Darwin", await listenPodmanSocket(context));
    const other = join(f.root, "other");
    const bin = join(f.root, "bin");
    const clipboard = join(f.root, "clipboard");
    const demo = (consolePassword: string) =>
      JSON.stringify({ processId: String(process.pid), consolePassword });
    await mkdir(other);
    await writeFile(join(f.state, "demo.json"), demo("first-demo"));
    await writeFile(join(other, "demo.json"), demo("second-demo"));
    await writeFile(
      join(other, "state.json"),
      JSON.stringify({
        ...preparedState(),
        containerEndpoint: `unix://${await listenPodmanSocket(context)}`,
      }),
    );
    // Opening the output even for an empty stream records whether the clipboard started.
    await writeCommand(bin, "pbcopy", `cat > '${clipboard}'`);
    const copy = (dir: string) =>
      spawnSync("scripts/k3d", ["copy", "occ-password"], {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          OCC_K3D_STATE_DIR: dir,
          OCC_K3D_CONTAINER_ENGINE: "podman",
          CONTAINER_CONNECTION: "",
          DOCKER_HOST: "",
          CONTAINER_HOST: f.endpoint,
          OCC_K3D_PODMAN_SOCKET: "",
          PATH: `${bin}:/usr/bin:/bin`,
        },
      });

    // Either live link would pair the second password with the first directory’s journal.
    for (const [file, dir, targetDir, diagnostic] of [
      ["demo.json", f.state, other, /cannot copy from a linked demo.json/],
      ["state.json", other, f.state, /prepared state is unreadable/],
    ] as const) {
      for (const kind of ["symlink", "hard link", "dangling symlink"]) {
        await context.test(`${kind} at ${file}`, async () => {
          const path = join(dir, file);
          const target = join(targetDir, kind === "dangling symlink" ? "missing" : file);
          await rename(path, `${path}.saved`);
          try {
            await (kind === "hard link" ? link : symlink)(target, path);
            const result = copy(dir);
            await assert.rejects(access(clipboard), { code: "ENOENT" });
            assert.equal(result.status, 1, result.stderr);
            assert.match(result.stderr, diagnostic);
          } finally {
            await rename(`${path}.saved`, path);
            await rm(clipboard, { force: true });
          }
        });
      }
    }
    // A stable link to the directory keeps the two regular files together.
    const alias = join(f.root, "alias");
    await symlink(f.state, alias);
    for (const dir of [f.state, alias]) {
      const result = copy(dir);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await readFile(clipboard, "utf8"), "first-demo");
      await unlink(clipboard);
    }
  });

  test("macOS down refuses a state path that selects two different journals", async (context) => {
    for (const mode of ["override", "discovery"] as const) {
      await context.test(mode, async (t) => {
        const f = await cleanupFixture(t, "Darwin", await listenPodmanSocket(t));
        const other = `unix://${await listenPodmanSocket(t)}`;
        const physical = join(f.root, "physical");
        const link = join(f.root, "link");
        const suffix = "openclaw-enterprise/k3d-podman-codex";
        const selected = join(physical, suffix);
        await mkdir(join(physical, "leaf"), { recursive: true });
        await symlink(join(physical, "leaf"), link);
        await mkdir(selected, { recursive: true });

        // Both are valid same-checkout journals with no resources left. The shell
        // follows link/.. to physical, but cleanup's path.resolve reaches f.root.
        const selectedBytes = JSON.stringify({
          ...preparedState(),
          containerEndpoint: f.endpoint,
          resources: [],
        });
        const foreignBytes = JSON.stringify({
          ...preparedState(),
          containerEndpoint: other,
          resources: [],
        });
        const selectedFile = join(selected, "state.json");
        const foreignFile = join(f.state, "state.json");
        const marker = join(selected, "ready");
        await writeFile(selectedFile, selectedBytes);
        await writeFile(foreignFile, foreignBytes);
        await writeFile(marker, "ready");
        // Record entry and run the real cleanup, including its lock, journal
        // validation and removal. No engine resources are needed.
        await writeCommand(
          join(f.root, "bin"),
          "node",
          `if [ "$1" = scripts/ci/cleanup.ts ]; then echo cleanup >> '${f.log}'; fi
exec '${process.execPath}' "$@"`,
        );
        const ambiguous = `${link}/..`;
        const result = f.down({
          CONTAINER_HOST: f.endpoint,
          ...(mode === "override"
            ? { OCC_K3D_STATE_DIR: `${ambiguous}/${suffix}` }
            : { XDG_STATE_HOME: ambiguous }),
        });
        assert.equal(await readFile(foreignFile, "utf8"), foreignBytes);
        assert.equal(await readFile(selectedFile, "utf8"), selectedBytes);
        assert.equal(await readFile(marker, "utf8"), "ready");
        assert.equal(await readFile(f.log, "utf8"), "");
        assert.equal(result.status, 1, result.stderr);
        assert.match(
          result.stderr,
          /state directory must be an absolute UTF-8 path without \.\. components/,
        );

        // Each unambiguous path really can reach cleanup on its own endpoint.
        const first = f.down({ CONTAINER_HOST: f.endpoint, OCC_K3D_STATE_DIR: selected });
        assert.equal(first.status, 0, first.stderr);
        await assert.rejects(access(selectedFile), { code: "ENOENT" });
        await assert.rejects(access(marker), { code: "ENOENT" });
        assert.equal(await readFile(foreignFile, "utf8"), foreignBytes);
        const second = f.down({ CONTAINER_HOST: other, OCC_K3D_STATE_DIR: f.state });
        assert.equal(second.status, 0, second.stderr);
        await assert.rejects(access(foreignFile), { code: "ENOENT" });
        assert.equal((await readFile(f.log, "utf8")).match(/^cleanup$/gm)?.length, 2);
      });
    }
  });

  test("macOS refuses a state directory that Node would decode as another path", async (context) => {
    const f = await cleanupFixture(context, "Darwin", await listenPodmanSocket(context));
    // Bash can pass a raw byte that JS environment strings cannot represent.
    // Put a real journal at the replacement character Node would use instead.
    await symlink(f.state, join(f.root, "\ufffd"));
    const startup = join(f.root, "state-path.sh");
    await writeFile(startup, `export OCC_K3D_STATE_DIR="$XDG_STATE_HOME/$(printf '\\377')"\n`);
    await f.expectRefusal(
      { CONTAINER_HOST: f.endpoint, BASH_ENV: startup },
      /state directory must be an absolute UTF-8 path/,
    );
    await f.expectCleanup({ CONTAINER_HOST: f.endpoint });
  });

  test("macOS refuses lossy Podman socket paths before probing or cleaning another endpoint", async (context) => {
    for (const [kind, suffix] of [
      ["newline", Buffer.from("\n")],
      ["invalid UTF-8", Buffer.from([255])],
      ["URL query delimiter", Buffer.from("?other")],
      ["trailing space", Buffer.from(" ")],
    ] as const) {
      await context.test(kind, async (t) => {
        const first = await listenPodmanSocket(t);
        const second = await listenPodmanSocket(t);
        // The old shell capture drops the newline. UTF-8 decoding can replace an
        // invalid byte with U+FFFD. Put a working socket at that other spelling.
        const decoy = kind === "invalid UTF-8" ? first + "\ufffd" : first;
        if (decoy !== first) {
          await rename(first, decoy);
        }
        const target = Buffer.concat([Buffer.from(first), suffix]);
        try {
          await rename(second, target);
        } catch (error) {
          if (
            kind === "invalid UTF-8" &&
            error instanceof Error &&
            "code" in error &&
            error.code === "EILSEQ"
          ) {
            t.skip("filesystem rejects non-UTF-8 names");
            return;
          }
          throw error;
        }
        const f = await cleanupFixture(t, "Darwin", decoy);
        const alias = join(f.root, "selected.sock");
        await symlink(target, alias);
        // Also exercise the Machine formatter's own terminating newline, before
        // any shell capture could discard trailing bytes from the filename.
        await writeFile(f.inspected, Buffer.concat([target, Buffer.from("\n")]));
        for (const host of [`unix://${alias}`, ""]) {
          await f.expectRefusal({ CONTAINER_HOST: host });
        }
        // The decoy and its matching journal really can reach the same probe and cleanup.
        await f.expectCleanup({ CONTAINER_HOST: f.endpoint });
      });
    }
  });

  test("macOS refuses ambiguous Podman socket aliases before probing or cleaning the target", async (context) => {
    for (const [kind, ending] of [
      ["query", ".sock?other"],
      ["fragment", ".sock#other"],
      ["percent escape", "%2Esock"],
      ["trailing space", ".sock "],
    ] as const) {
      await context.test(kind, async (t) => {
        const first = await listenPodmanSocket(t);
        const second = await listenPodmanSocket(t);
        // A URL client can select the first socket. The literal alias leads to the
        // second socket, whose journal would authorize cleanup after the rewrite.
        const alias = first.replace(/\.sock$/u, ending);
        await symlink(second, alias);
        const host = `unix://${alias}`;
        assert.equal(decodeURIComponent(new URL(host).pathname), first);
        const f = await cleanupFixture(t, "Darwin", second);
        await writeFile(f.inspected, `${host}\n`);
        for (const env of [
          { CONTAINER_HOST: host },
          { DOCKER_HOST: host },
          { OCC_K3D_PODMAN_SOCKET: alias },
          { CONTAINER_HOST: f.endpoint, DOCKER_HOST: host },
          { CONTAINER_HOST: f.endpoint, OCC_K3D_PODMAN_SOCKET: alias },
          { DOCKER_HOST: host, OCC_K3D_PODMAN_SOCKET: second },
          { OCC_K3D_CONTAINER_ENGINE: "" },
        ]) {
          await f.expectRefusal(env);
        }
        await f.expectCleanup({ CONTAINER_HOST: f.endpoint });
      });
    }
  });

  test("macOS requires explicit Podman selectors to resolve to the same socket", async (context) => {
    const first = await listenPodmanSocket(context);
    const second = await listenPodmanSocket(context);
    const f = await cleanupFixture(context, "Darwin", second);
    const alias = join(f.root, "other.sock");
    await symlink(first, alias);
    await f.expectRefusal(
      { OCC_K3D_PODMAN_SOCKET: second, DOCKER_HOST: `unix://${first}` },
      /must select the same Podman socket/,
    );
    // Even without "podman" in DOCKER_HOST, the explicit Podman override requires agreement.
    await f.expectRefusal(
      {
        OCC_K3D_CONTAINER_ENGINE: "",
        OCC_K3D_PODMAN_SOCKET: second,
        DOCKER_HOST: `unix://${alias}`,
      },
      /must select the same Podman socket/,
    );
    await f.expectRefusal(
      { OCC_K3D_CONTAINER_ENGINE: "podman-rootful", DOCKER_HOST: f.endpoint },
      /OCC_K3D_CONTAINER_ENGINE=podman-rootful/,
    );
    const same = join(f.root, "same.sock");
    await symlink(second, same);
    await f.expectCleanup({
      OCC_K3D_CONTAINER_ENGINE: "",
      OCC_K3D_PODMAN_SOCKET: `unix://${same}`,
      DOCKER_HOST: `unix://${same}`,
      CONTAINER_HOST: f.endpoint,
    });
  });

  test("macOS stops bare down when the Podman socket alias moves between Harnesses", async (context) => {
    for (const selector of ["CONTAINER_HOST", "DOCKER_HOST", "OCC_K3D_PODMAN_SOCKET", "machine"]) {
      await context.test(selector, async (t) => {
        const root = await temporaryDirectory(t, "oce-k3d-moving-alias-");
        const bin = join(root, "bin");
        await mkdir(bin);
        const first = await listenPodmanSocket(t);
        const second = await listenPodmanSocket(t);
        const alias = join(root, "active.sock");
        await symlink(first, alias);
        const firstEndpoint = `unix://${first}`;
        const secondEndpoint = `unix://${second}`;
        const state = join(root, "openclaw-enterprise");
        const codex = join(state, "k3d-podman-codex");
        const openclaw = join(state, "k3d-podman-openclaw");
        const codexJournal = join(codex, "state.json");
        const openclawJournal = join(openclaw, "state.json");
        const firstState = { ...preparedState(), containerEndpoint: firstEndpoint };
        const secondBytes = JSON.stringify({
          ...preparedState(),
          lane: "openshell",
          containerEndpoint: secondEndpoint,
        });
        await mkdir(codex, { recursive: true });
        await mkdir(openclaw, { recursive: true });
        await writeFile(codexJournal, JSON.stringify(firstState));
        await writeFile(openclawJournal, secondBytes);
        const marker = join(openclaw, "demo.json");
        await writeFile(marker, '{"processId":"999999999"}');
        const cleanups = join(root, "cleanups");
        const probes = join(root, "probes");
        await writeFile(probes, "");
        await writeCommand(bin, "uname", "echo Darwin");
        await writeCommand(bin, "podman-compose", "exit 0");
        await writeCommand(bin, "k3d", "exit 91");
        await writeCommand(bin, "kubectl", "exit 91");
        // Both engines answer. A failed probe must not hide a switch to the second engine.
        await writeCommand(
          bin,
          "podman",
          `if [ "$1" = machine ] && [ "$2" = inspect ]; then echo '${alias}'; exit 0; fi
if [ "$1" = info ]; then echo "$CONTAINER_HOST" >> '${probes}'; exit 0; fi
exit 90`,
        );
        // Move the alias synchronously inside the first cleanup, before the next child starts.
        await writeCommand(
          bin,
          "node",
          `if [ "$1" = -e ]; then exec '${process.execPath}' "$@"; fi
[ "$1" = scripts/ci/cleanup.ts ] && [ "$2" = --state ] || exit 92
printf '%s|%s|%s|%s\\n' "$3" "$DOCKER_HOST" "$CONTAINER_HOST" "$OCC_K3D_CONTAINER_ENDPOINT" >> '${cleanups}'
case "$3" in
  '${codexJournal}') rm '${alias}' && ln -s '${second}' '${alias}' || exit 93 ;;
  '${openclawJournal}') ;;
  *) exit 94 ;;
esac
rm "$3"`,
        );
        const result = spawnSync("scripts/k3d", ["down"], {
          cwd: repositoryRoot,
          encoding: "utf8",
          env: {
            ...process.env,
            XDG_STATE_HOME: root,
            OCC_K3D_STATE_DIR: "",
            OCC_K3D_CONTAINER_ENGINE: "podman",
            CONTAINER_CONNECTION: "",
            DOCKER_HOST: selector === "DOCKER_HOST" ? `unix://${alias}` : "",
            CONTAINER_HOST: selector === "CONTAINER_HOST" ? `unix://${alias}` : "",
            OCC_K3D_PODMAN_SOCKET: selector === "OCC_K3D_PODMAN_SOCKET" ? alias : "",
            PATH: `${bin}:/usr/bin:/bin`,
          },
        });
        assert.equal(await readlink(alias), second);
        assert.equal(
          await readFile(cleanups, "utf8"),
          `${codexJournal}|${firstEndpoint}|${firstEndpoint}|${firstEndpoint}\n`,
        );
        assert.equal(
          await readFile(probes, "utf8"),
          selector === "machine" ? "" : `${firstEndpoint}\n${firstEndpoint}\n`,
        );
        await assert.rejects(access(codexJournal), { code: "ENOENT" });
        assert.equal(await readFile(openclawJournal, "utf8"), secondBytes);
        assert.equal(await readFile(marker, "utf8"), '{"processId":"999999999"}');
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /container endpoint changed during cleanup/);
      });
    }
  });

  test("macOS refuses a missing Podman socket even when Podman Machine is available", async (context) => {
    await assert.rejects(
      runLauncher(context, "podman", ["info"], { podmanHost: "missing" }),
      /CONTAINER_HOST must select an existing local Podman socket/,
    );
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
