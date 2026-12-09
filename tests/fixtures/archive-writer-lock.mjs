// Run inside the non-root production image on a private tmpfs. Use the same
// launcher and writer as the chart, including the image's util-linux binary.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, readFile, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const directory = "/archive";
const env = {
  ...process.env,
  OCC_AUDIT_ARCHIVE_DIRECTORY: directory,
  OCC_AUDIT_ARCHIVE_LOCATION_ID: "primary",
  OCC_AUDIT_ARCHIVE_OWNER: "system/oce/volume",
};
const lock = directory + "/.writer.lock";
const launcher = "apps/controller/src/archive-writer-lock.sh";
const children = [];
function launch(executable, args, environment = env) {
  const child = spawn(executable, args, { env: environment, stdio: ["ignore", "ignore", "pipe"] });
  children.push(child);
  return child;
}
async function waitFor(check) {
  const deadline = Date.now() + 6500;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) {
      return result;
    }
    await delay(40);
  }
  throw new Error("Archive process did not reach its expected state.");
}
// A message can arrive in more than one chunk: flock writes its name first.
async function stderrMatching(child, pattern) {
  let text = "";
  child.stderr.on("data", (chunk) => {
    text += chunk;
  });
  await waitFor(() => pattern.test(text));
}
async function status(port) {
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/internal/audit-archive/status", {
      signal: AbortSignal.timeout(500),
    });
    return (await response.json()).state;
  } catch {
    return undefined;
  }
}
async function childProcess(parent, command) {
  const pids = await readFile("/proc/" + parent.pid + "/task/" + parent.pid + "/children", "utf8");
  for (const pid of pids.trim().split(/\s+/u)) {
    const argv = (await readFile("/proc/" + pid + "/cmdline", "utf8").catch(() => "")).split("\0");
    if (pid && argv[0].split("/").at(-1) === command) {
      if (command === "flock") {
        assert.deepEqual(argv.slice(1, 4), ["-F", "-x", lock]);
      }
      return Number(pid);
    }
  }
}
async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
}

try {
  assert.equal(process.getuid(), 1000);
  await chmod(directory, 0o500);
  const reader = launch("node", ["apps/controller/src/archive-storage.mjs", "reader"]);
  const first = launch("/bin/sh", [launcher]);
  await stderrMatching(first, /Permission denied/iu);
  await waitFor(async () => (await status(8080)) === "unavailable");
  await chmod(directory, 0o700);
  await waitFor(async () => (await status(8080)) === "available");
  assert.equal((await stat(lock)).mode & 0o777, 0o600);
  assert.equal((await stat(directory + "/archive-identity.json")).mode & 0o777, 0o600);
  const holder = await waitFor(() => childProcess(first, "node"));
  // A shared probe must conflict too. A shared or released writer lock would let it in.
  assert.equal(spawnSync("/usr/bin/flock", ["-n", "-s", lock, "true"]).status, 1);
  const second = launch("/bin/sh", [launcher]);
  const waiter = await waitFor(() => childProcess(second, "flock"));
  process.kill(holder, "SIGKILL");
  // -F hands the very same process and its locked file descriptor to Node.
  await waitFor(async () => (await childProcess(second, "node")) === waiter);
  await waitFor(async () => (await status(8080)) === "available");
  assert.equal(spawnSync("/usr/bin/flock", ["-n", "-s", lock, "true"]).status, 1);
  await stop(first);
  await stop(second);
  await waitFor(async () => (await status(8080)) === "unavailable");
  const wrongOwner = launch("/bin/sh", [launcher], {
    ...env,
    OCC_AUDIT_ARCHIVE_OWNER: "system/other/volume",
  });
  await stderrMatching(wrongOwner, /different owner/u);
  await stop(wrongOwner);
  await writeFile(directory + "/.oce-archive-probe-12345678-1234-1234-1234-123456789abc", "stale");
  const restored = launch("/bin/sh", [launcher]);
  await waitFor(async () => (await status(8080)) === "available");
  await assert.rejects(
    stat(directory + "/.oce-archive-probe-12345678-1234-1234-1234-123456789abc"),
    { code: "ENOENT" },
  );
  await writeFile(directory + "/fill", Buffer.alloc(33 * 1024 * 1024)).catch((error) =>
    assert.equal(error.code, "ENOSPC"),
  );
  assert.equal(await status(8080), "full");
  await writeFile(directory + "/fill", "");
  await waitFor(async () => (await status(8080)) === "available");
  await stop(restored);
  await stop(reader);
  console.log("exclusive writer recovered");
} finally {
  await Promise.all(children.map(stop));
}
