import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { NativeCodexPluginCatalogReader } from "../../apps/controller/src/drivers/plugin/stdio-catalog-reader.ts";
import { requestFailure } from "../../apps/controller/src/http/errors.ts";
import { NotImplementedError } from "../../packages/occ/src/index.ts";
import type { CodexCatalogPeer } from "../fixtures/codex-catalog-peer.mts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import {
  calendarPluginId,
  codexCatalogFixture,
  context as driverContext,
  linearPluginId,
  thirdPluginId,
} from "./plugin-driver-fixtures.ts";

function writePeerSettings(directory: string, settings: CodexCatalogPeer) {
  return writeFile(join(directory, "peer.json"), JSON.stringify(settings));
}

async function installPeer(directory: string, settings: CodexCatalogPeer): Promise<string> {
  const executable = join(directory, "codex-fixture.mts");
  await copyFile(new URL("../fixtures/codex-catalog-peer.mts", import.meta.url), executable);
  await writePeerSettings(directory, settings);
  await chmod(executable, 0o755);
  return executable;
}

test("native Codex catalog reader accepts initialized logged-in accounts and opaque remote IDs", async (context) => {
  const directory = await temporaryDirectory(context, "occ-codex-plugin-reader-");
  const catalogResponse = codexCatalogFixture();
  const executable = await installPeer(directory, {
    scenario: "catalog",
    accountType: "chatgpt",
    catalog: catalogResponse,
  });

  const reader = new NativeCodexPluginCatalogReader({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 1_000,
  });

  const catalog = await reader.listCatalog();
  assert.deepEqual(
    catalog.map((entry) => entry.id),
    [linearPluginId, calendarPluginId, thirdPluginId],
  );
  const third = catalog[2];
  assert.ok(third);
  assert.equal(third.name, "Third Plugin");

  await writePeerSettings(directory, {
    scenario: "catalog",
    accountType: "apiKey",
    catalog: catalogResponse,
  });
  await assert.rejects(reader.listCatalog(), /ChatGPT\/Codex-backed account/);
});

test("native Codex catalog reader rejects, without crashing, when Codex closes its input early", async (context) => {
  const directory = await temporaryDirectory(context, "occ-codex-plugin-reader-");
  // Answers initialize after closing stdin, so the reader's next write hits a closed pipe.
  const executable = await installPeer(directory, { scenario: "closed-input" });
  const uncaught: NodeJS.ErrnoException[] = [];
  const record = (error: NodeJS.ErrnoException) => {
    uncaught.push(error);
  };
  // Record any uncaught error so the assertion below names it.
  process.prependListener("uncaughtException", record);
  context.after(() => process.off("uncaughtException", record));

  const reader = new NativeCodexPluginCatalogReader({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 5_000,
  });
  await assert.rejects(reader.listCatalog(), (error: unknown) => {
    assert.ok(error instanceof NotImplementedError);
    assert.equal(
      error.message,
      "Codex plugin catalog discovery could not send its request to Codex.",
    );
    return true;
  });
  await delay(100);
  assert.deepEqual(
    uncaught.map((error) => error.code ?? error.message),
    [],
  );
});

test("native Codex catalog reader does not echo the Codex app-server error message", async (context) => {
  const directory = await temporaryDirectory(context, "occ-codex-plugin-reader-");
  const executable = await installPeer(directory, { scenario: "rpc-error" });

  const reader = new NativeCodexPluginCatalogReader({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 5_000,
  });
  const error = await reader.listCatalog().then(
    () => assert.fail("the catalog read must fail"),
    (rejection: unknown) => rejection,
  );
  assert.ok(error instanceof NotImplementedError, String(error));
  // The 501 body carries this message; it names the request, never the app-server's text.
  const body = requestFailure(error);
  assert.equal(body.status, 501);
  assert.equal(body.message, "Codex plugin catalog discovery failed during account/read.");
  assert.ok(!body.message.includes(directory));
});

test("native Codex catalog reader kills a Codex process that ignores SIGTERM after an abort", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "occ-codex-plugin-reader-"));
  const pidFile = join(directory, "codex.pid");
  let cleanupPid: number | undefined;
  context.after(async () => {
    if (cleanupPid !== undefined) {
      try {
        process.kill(cleanupPid, "SIGKILL");
      } catch {
        // Already gone: the reader stopped it.
      }
    }
    await rm(directory, { recursive: true, force: true });
  });
  // The PID file appears only once the SIGTERM handler is installed (rename is atomic).
  const executable = await installPeer(directory, { scenario: "ignore-term" });

  const reader = new NativeCodexPluginCatalogReader({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 60_000,
  });
  const controller = new AbortController();
  const listed = reader.listCatalog(controller.signal);
  listed.catch(() => {});
  const pid = await waitFor(
    "the Codex fixture to start",
    () =>
      readFile(pidFile, "utf8").then(
        (text) => Number(text) || undefined,
        () => undefined,
      ),
    30_000,
  );
  cleanupPid = pid;
  assert.ok(pid > 0, "the Codex fixture did not start");
  controller.abort();
  await assert.rejects(listed, /aborted/);
  // The aborted Codex app-server must not outlive the request.
  await waitFor(
    "the aborted Codex app-server to exit",
    () => {
      try {
        process.kill(pid, 0);
        return undefined;
      } catch {
        return true;
      }
    },
    { timeoutMs: 5_000, intervalMs: 50 },
  );
  cleanupPid = undefined;
});

// The npm Codex launcher forwards signals to a separate binary over inherited stdio.
// A direct-child exit does not prove that binary stopped or released our pipes.
test(
  "native Codex catalog tears down its owned launcher group",
  { skip: process.platform === "win32" },
  async (t) => {
    for (const mode of ["abort-forward", "abort-exit", "timeout", "success"]) {
      await t.test(mode, async (t) => {
        const directory = await temporaryDirectory(t, "oce-codex-catalog-group-");
        const pidFile = join(directory, "pids.json");
        let pids: { launcher: number; binary: number } | undefined;
        t.after(() => {
          for (const pid of pids ? Object.values(pids) : []) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              /* already stopped */
            }
          }
        });
        const binary = join(directory, "binary.mjs");
        await writeFile(
          binary,
          `
import { writeFileSync, renameSync } from "node:fs";
import { createInterface } from "node:readline";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, JSON.stringify({ launcher: process.ppid, binary: process.pid }));
renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)});
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (${JSON.stringify(mode)} !== "success" || !request.id) return;
  const result = request.method === "account/read"
    ? { account: { type: "chatgpt", email: "fixture@example.test", planType: "team" }, requiresOpenaiAuth: true, workspaceRouting: null }
    : request.method === "plugin/list"
      ? { marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: [] }
      : { userAgent: "codex-fixture", codexHome: process.env.CODEX_HOME, platformFamily: "unix", platformOs: process.platform === "darwin" ? "macos" : process.platform };
  console.log(JSON.stringify({ id: request.id, result }));
});
setInterval(() => {}, 1000);
`,
        );
        const executable = join(directory, "codex.mjs");
        await writeFile(
          executable,
          `#!/usr/bin/env node
import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(binary)}], { stdio: "inherit" });
process.on("SIGTERM", () => {
  if (${JSON.stringify(mode)} === "abort-forward") child.kill("SIGTERM");
  else process.exit(0);
});
child.on("exit", () => process.exit(0));
`,
        );
        await chmod(executable, 0o755);
        const options = {
          codexExecutable: executable,
          codexHome: directory,
          requestTimeoutMs: 5_000,
        };
        if (mode === "success") {
          // The caller must have no polling timer to keep it alive after discovery.
          const script = `
            import assert from "node:assert/strict";
            import { CodexPluginDriver } from "./apps/controller/src/drivers/plugin/index.ts";
            import { context } from "./tests/conformance/plugin-driver-fixtures.ts";
            const driver = new CodexPluginDriver(${JSON.stringify(options)});
            assert.deepEqual(await driver.listCatalog({ ...context("dedicated"), signal: new AbortController().signal }), []);
          `;
          const caller = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
            cwd: join(import.meta.dirname, "../.."),
            encoding: "utf8",
            timeout: 10_000,
          });
          pids = JSON.parse(await readFile(pidFile, "utf8"));
          assert.equal(caller.status, 0, caller.stderr);
        } else {
          const controller = new AbortController();
          const driver = new CodexPluginDriver(options);
          const listed = driver.listCatalog({
            ...driverContext("dedicated"),
            signal: controller.signal,
          });
          listed.catch(() => {});
          pids = await waitFor(
            "the launched binary to install its termination handler",
            () =>
              readFile(pidFile, "utf8").then(
                (text) => JSON.parse(text),
                () => undefined,
              ),
            30_000,
          );
          if (mode.startsWith("abort")) {
            controller.abort();
          }
          await assert.rejects(listed, mode === "timeout" ? /timed out/ : /aborted/);
        }
        assert.ok(pids);
        const owned = Object.values(pids);
        await waitUntil(
          "both catalog processes to stop",
          () => owned.every((pid) => catalogProcessStopped(pid)),
          { timeoutMs: 5_000, intervalMs: 50 },
        );
      });
    }
  },
);

// ESRCH is a reaped process. A zombie still has a process-table entry, so only ps
// can identify it. ps failing after a live probe is not proof that it stopped.
function catalogProcessStopped(pid: number, env = process.env) {
  const exited = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  };
  if (exited()) {
    return true;
  }
  try {
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", env })
      .trim()
      .startsWith("Z");
  } catch (error) {
    if (exited()) {
      return true;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`could not observe catalog process ${pid}: ${detail}`, { cause: error });
  }
}

test(
  "catalog stop observation does not treat a live unobservable process as stopped",
  { skip: process.platform === "win32" },
  async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"]);
    const blind = { ...process.env, PATH: "" };
    try {
      const pid = child.pid;
      assert.ok(pid && pid > 0);
      assert.throws(() => catalogProcessStopped(pid, blind), /could not observe catalog process/);
      child.kill("SIGKILL");
      await waitUntil("the observation fixture to be reaped", () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH";
        }
      });
      assert.equal(catalogProcessStopped(pid, blind), true);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // The reaped fixture has nothing left to signal.
      }
    }
  },
);

test(
  "native Codex catalog does not linger after its process group is already gone",
  { skip: process.platform === "win32" },
  async (t) => {
    const directory = await temporaryDirectory(t, "oce-codex-catalog-gone-");
    const executable = join(directory, "codex.mjs");
    const requestFile = join(directory, "request.json");
    await writeFile(
      executable,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", (line) => {
  writeFileSync(${JSON.stringify(requestFile)}, JSON.stringify({ pid: process.pid, request: JSON.parse(line) }));
  process.exit(0);
});
`,
    );
    await chmod(executable, 0o755);
    const driverModule = join(
      import.meta.dirname,
      "../../apps/controller/src/drivers/plugin/index.ts",
    );
    const script = `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";
      import { CodexPluginDriver } from ${JSON.stringify(driverModule)};
      const driver = new CodexPluginDriver({
        codexExecutable: ${JSON.stringify(executable)},
        codexHome: ${JSON.stringify(directory)},
        requestTimeoutMs: 5_000,
      });
      // Observe real OS signals without replacing their outcomes. This subprocess
      // owns the wrapper, so other tests cannot see it.
      const kill = process.kill.bind(process);
      const groupSignals = [];
      process.kill = (pid, signal) => {
        try {
          const result = kill(pid, signal);
          if (pid < 0) groupSignals.push({ pid, signal, code: null });
          return result;
        } catch (error) {
          if (pid < 0) groupSignals.push({ pid, signal, code: error.code });
          throw error;
        }
      };
      const listed = driver.listCatalog({
        namespace: { id: "ns_plugin", name: "Plugin conformance", status: "ready", createdAt: "2026-09-08T00:00:00.000Z" },
        agent: { id: "agent_plugin", namespaceId: "ns_plugin", name: "Plugin agent", configurationId: "cfg_plugin", executionMode: "dedicated", servicePrincipalId: "sp_plugin", createdAt: "2026-09-08T00:00:00.000Z" },
        harness: { id: "codex", version: "2026.9.0", mode: "dedicated" },
        configuration: {},
        signal: new AbortController().signal,
      });
      await assert.rejects(listed, {
        name: "NotImplementedError",
        message: "Codex plugin catalog discovery exited before responding with status 0.",
      });
      const consumed = JSON.parse(readFileSync(${JSON.stringify(requestFile)}, "utf8"));
      assert.equal(consumed.request.method, "initialize");
      assert.ok(consumed.request.id);
      assert.deepEqual(groupSignals, [{ pid: -consumed.pid, signal: "SIGTERM", code: "ESRCH" }]);
      process.kill = kill;
      process.stdout.write(String(Date.now()));
    `;
    const started = Date.now();
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", script],
      { encoding: "utf8", timeout: 4_000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const settledAt = Number(result.stdout);
    assert.ok(Number.isFinite(settledAt), result.stdout);
    const tail = Date.now() - settledAt;
    assert.ok(
      tail < 800 && settledAt >= started,
      `the caller stayed ${tail}ms after discovery settled`,
    );
  },
);

test("Codex native catalog rejects a non-object response without escaping discovery", async (t) => {
  const directory = await temporaryDirectory(t, "oce-codex-catalog-shape-");
  // The configured peer writes valid JSON with an invalid JSON-RPC envelope.
  // Exercise the public Driver and real OS pipes, not a substituted reader.
  const executable = await installPeer(directory, { scenario: "invalid-envelope" });
  const driver = new CodexPluginDriver({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 1_000,
  });
  await assert.rejects(driver.listCatalog(driverContext("dedicated")), (error: unknown) => {
    assert.ok(error instanceof NotImplementedError);
    assert.match(error.message, /returned an invalid JSON-RPC response/);
    return true;
  });
});

test("Codex native catalog rejects a malformed plugin/list result as discovery failure", async (t) => {
  const directory = await temporaryDirectory(t, "oce-codex-catalog-result-");
  const resultFile = join(directory, "plugin-list-result.json");
  // Valid envelopes from a logged-in account; only the plugin/list result varies.
  const executable = await installPeer(directory, { scenario: "catalog-file" });
  const driver = new CodexPluginDriver({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 5_000,
  });
  const listWith = async (result: unknown) => {
    await writeFile(resultFile, JSON.stringify(result));
    return await driver.listCatalog(driverContext("dedicated"));
  };
  const curated = (plugins: unknown) => ({
    marketplaces: [{ name: "openai-curated-remote", plugins }],
  });

  // Control: the same fixture serves a well-formed catalog.
  assert.deepEqual(
    (await listWith(codexCatalogFixture())).map((entry) => entry.id),
    [linearPluginId, calendarPluginId, thirdPluginId],
  );
  for (const empty of [
    { marketplaces: [] },
    { marketplaces: [{ name: "another-marketplace", plugins: [] }] },
    curated([]),
  ]) {
    assert.deepEqual(await listWith(empty), []);
  }
  const malformed = {
    "null result": null,
    "array result": [],
    "string result": "catalog",
    "result without marketplaces": {},
    "null marketplaces": { marketplaces: null },
    "curated marketplace without plugins": curated(undefined),
    "null curated plugin list": curated(null),
    "non-array curated plugin list": curated({}),
    "null plugin summary": curated([null]),
    "plugin without an ID": curated([{ remotePluginId: "linear" }]),
    "plugin from another marketplace": curated([
      { id: "linear@openai-internal-testing", remotePluginId: "linear" },
    ]),
  };
  for (const [name, result] of Object.entries(malformed)) {
    await assert.rejects(
      listWith(result),
      (error: unknown) => {
        assert.ok(error instanceof NotImplementedError, `${name}: ${error}`);
        assert.equal(
          error.message,
          "Codex plugin catalog discovery returned an invalid plugin catalog.",
          name,
        );
        return true;
      },
      name,
    );
  }
});
