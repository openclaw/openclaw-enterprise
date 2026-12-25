import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { chmod, copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CodexPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { NativeCodexPluginCatalogReader } from "../../apps/controller/src/drivers/plugin/stdio-catalog-reader.ts";
import { requestFailure } from "../../apps/controller/src/http/errors.ts";
import { NotImplementedError } from "../../packages/occ/src/index.ts";
import type { CodexCatalogPeer } from "../fixtures/codex-catalog-peer.mts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor } from "../helpers/wait-for.ts";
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

function systemErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

// A killed process can remain a zombie when PID 1 does not reap it. signal 0
// still succeeds for that PID. A missing state record is not itself a zombie:
// recheck the PID and accept only ESRCH.
function processState(pid: number): "zombie" | "running" | "unreadable" {
  if (process.platform === "linux") {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      if (systemErrorCode(error) === "ENOENT") {
        return "unreadable";
      }
      throw new Error(`Cannot read the state of process ${pid}.`, { cause: error });
    }
    const state = stat
      .slice(stat.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[0];
    if (state === undefined || state.length === 0) {
      return "unreadable";
    }
    return state === "Z" ? "zombie" : "running";
  }
  if (process.platform === "darwin") {
    try {
      const stat = execFileSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], {
        encoding: "utf8",
      }).trim();
      if (stat.length === 0) {
        return "unreadable";
      }
      return stat.startsWith("Z") ? "zombie" : "running";
    } catch (error) {
      const status =
        typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
      if (status === 1) {
        return "unreadable";
      }
      throw new Error(`Cannot read the state of process ${pid}.`, { cause: error });
    }
  }
  return "running";
}

function signalZero(pid: number): "present" | "gone" {
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    if (systemErrorCode(error) === "ESRCH") {
      return "gone";
    }
    throw new Error(
      `Cannot determine whether process ${pid} is running (${systemErrorCode(error) ?? "unknown"}).`,
      { cause: error },
    );
  }
}

function processHasExited(pid: number): true | undefined {
  if (signalZero(pid) === "gone") {
    return true;
  }
  const state = processState(pid);
  if (state === "zombie") {
    return true;
  }
  if (state === "running") {
    return undefined;
  }
  if (signalZero(pid) === "gone") {
    return true;
  }
  throw new Error(`Cannot read the state of process ${pid}.`);
}

const FIXTURE_DESCENDANT_MARK = "OCE_CATALOG_DESCENDANT=1";

// A saved PID can be reused after the descendant exits. Signal it only while
// its command and environment still identify this fixture.
function fixtureOwnsDescendant(pid: number, executable: string): boolean {
  if (executable.length === 0) {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const command = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const environment = readFileSync(`/proc/${pid}/environ`, "utf8");
      return command.includes(executable) && environment.includes(FIXTURE_DESCENDANT_MARK);
    } catch {
      return false;
    }
  }
  if (process.platform === "darwin") {
    try {
      const command = execFileSync("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)], {
        encoding: "utf8",
      });
      return command.includes(executable) && command.includes(FIXTURE_DESCENDANT_MARK);
    } catch {
      return false;
    }
  }
  return false;
}

function stopOwnedDescendant(pid: number, executable: string): void {
  if (!fixtureOwnsDescendant(pid, executable)) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone: the reader stopped it.
  }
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
  await waitFor("the aborted Codex app-server to exit", () => processHasExited(pid), {
    timeoutMs: 5_000,
    intervalMs: 50,
  });
  cleanupPid = undefined;
});

function readDescendantPid(directory: string): Promise<number | undefined> {
  return readFile(join(directory, "descendant.pid"), "utf8").then(
    (text) => Number(text) || undefined,
    () => undefined,
  );
}

async function waitUntilExited(pid: number): Promise<void> {
  await waitFor("the catalog descendant to exit", () => processHasExited(pid), {
    timeoutMs: 5_000,
    intervalMs: 50,
  });
}

test("native Codex catalog reader stops a descendant that survives the launcher's SIGTERM", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "occ-codex-plugin-reader-"));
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
  const executable = await installPeer(directory, {
    scenario: "group-descendant",
    mode: "hold",
  });
  const driver = new CodexPluginDriver({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 30_000,
  });
  const controller = new AbortController();
  const listed = driver.listCatalog({
    ...driverContext("dedicated"),
    signal: controller.signal,
  });
  listed.catch(() => {});
  const pid = await waitFor(
    "the catalog descendant to start",
    () => readDescendantPid(directory),
    30_000,
  );
  cleanupPid = pid;
  controller.abort();
  await assert.rejects(listed, /aborted/);
  await waitUntilExited(pid);
  cleanupPid = undefined;
});

test("native Codex catalog reader stops a descendant when discovery times out", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "occ-codex-plugin-reader-"));
  let executable = "";
  let cleanupPid: number | undefined;
  let releaseCleanup = false;
  context.after(async () => {
    if (!releaseCleanup) {
      const recorded = cleanupPid ?? (await readDescendantPid(directory));
      if (recorded !== undefined) {
        stopOwnedDescendant(recorded, executable);
      }
    }
    await rm(directory, { recursive: true, force: true });
  });
  executable = await installPeer(directory, {
    scenario: "group-descendant",
    mode: "hold",
  });
  const driver = new CodexPluginDriver({
    codexExecutable: executable,
    codexHome: directory,
    // The deadline starts with the launcher. Leave room for the grandchild to
    // write its PID before discovery settles.
    requestTimeoutMs: 10_000,
  });
  const listed = driver.listCatalog({
    ...driverContext("dedicated"),
    signal: AbortSignal.timeout(30_000),
  });
  const settled = listed.then(
    () => ({ timedOut: false as const, error: undefined }),
    (error: unknown) => ({ timedOut: true as const, error }),
  );
  const ready = waitFor(
    "the catalog descendant to start",
    () => readDescendantPid(directory),
    30_000,
  ).then(
    (pid) => pid,
    () => undefined,
  );
  const first = await Promise.race([
    ready.then((pid) => ({ phase: "ready" as const, pid })),
    settled.then((value) => ({ phase: "settled" as const, value })),
  ]);
  const established = first.phase === "ready" ? first.pid : await readDescendantPid(directory);
  const outcome = first.phase === "settled" ? first.value : await settled;
  assert.equal(outcome.timedOut, true);
  assert.match(outcome.error instanceof Error ? outcome.error.message : "", /timed out/);
  // A timeout before the grandchild starts is not a failure to stop it.
  if (established === undefined) {
    return;
  }
  cleanupPid = established;
  await waitUntilExited(established);
  releaseCleanup = true;
  cleanupPid = undefined;
});

test("native Codex catalog reader stops a descendant after a successful catalog read", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "occ-codex-plugin-reader-"));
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
  const executable = await installPeer(directory, {
    scenario: "group-descendant",
    mode: "serve",
    catalog: codexCatalogFixture(),
  });
  const driver = new CodexPluginDriver({
    codexExecutable: executable,
    codexHome: directory,
    requestTimeoutMs: 5_000,
  });
  const catalog = await driver.listCatalog({
    ...driverContext("dedicated"),
    signal: AbortSignal.timeout(30_000),
  });
  assert.deepEqual(
    catalog.map((entry) => entry.id),
    [linearPluginId, calendarPluginId, thirdPluginId],
  );
  const pid = await waitFor(
    "the catalog descendant to start",
    () => readDescendantPid(directory),
    30_000,
  );
  cleanupPid = pid;
  await waitUntilExited(pid);
  cleanupPid = undefined;
});

test("catalog discovery exits after the launcher leaves a pipe-holding descendant", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "occ-codex-plugin-reader-"));
  let executable = "";
  let cleanupPid: number | undefined;
  let releaseCleanup = false;
  context.after(async () => {
    if (!releaseCleanup) {
      const recorded = cleanupPid ?? (await readDescendantPid(directory));
      if (recorded !== undefined) {
        stopOwnedDescendant(recorded, executable);
      }
    }
    await rm(directory, { recursive: true, force: true });
  });
  executable = await installPeer(directory, {
    scenario: "group-descendant",
    mode: "exit-early",
  });
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("../fixtures/codex-catalog-reader-exit.ts", import.meta.url)),
      executable,
      directory,
      "exit-early",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    output += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    output += chunk;
  });
  const code = await new Promise<number | null | "hung">((resolve) => {
    const deadline = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("hung");
    }, 8_000);
    child.once("exit", (status) => {
      clearTimeout(deadline);
      resolve(status);
    });
  });
  // Exit 0 means the child observed the launcher's early-exit error.
  assert.equal(code, 0, output);
  const descendant = await readDescendantPid(directory);
  assert.ok(descendant !== undefined && descendant > 0);
  cleanupPid = descendant;
  await waitUntilExited(descendant);
  releaseCleanup = true;
  cleanupPid = undefined;
});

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
