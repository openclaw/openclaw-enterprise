import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const bootstrap = resolve("deploy/runtime/openshell-bootstrap.cjs");

function bootstrapCommand(root: string, runtimeRoot: string, native = true) {
  const input = {
    root,
    runtimeRoot,
    native,
    directories: ["workspace", "codex-sessions", "node-state", "node-state/state"],
    links: [
      { path: "workspace", target: "workspace" },
      { path: ".codex/sessions", target: "codex-sessions" },
    ],
  };
  // Each invocation is a new Harness bootstrap process, with the previous one exited.
  return [
    process.execPath,
    "-e",
    `require(${JSON.stringify(bootstrap)}).prepareManaged(${JSON.stringify(input)})`,
  ] as const;
}

function launch(root: string, runtimeRoot: string, native = true) {
  const [command, ...args] = bootstrapCommand(root, runtimeRoot, native);
  return spawnSync(command, args, { encoding: "utf8" });
}

test("managed bootstrap retains files and atomic node state across isolated revision homes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oce-managed-bootstrap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const retained = join(root, "sandbox");
  const runtimeRoot = join(root, "runtime");
  await mkdir(retained);
  await chmod(retained, 0o1770);
  assert.equal(launch(retained, runtimeRoot).status, 0);
  const home = join(runtimeRoot, "home");
  await writeFile(join(home, "workspace/USER.md"), "retained workspace");
  await writeFile(join(home, ".codex/sessions/thread.jsonl"), "retained session");
  await writeFile(join(home, "revision-only.json"), "first revision config");
  const state = join(retained, "oce/node-state/state");
  await writeFile(join(state, "device.json.new"), "paired identity");
  await rename(join(state, "device.json.new"), join(state, "device.json"));
  // Replace the workload filesystem while keeping the same workspace volume.
  // The secret must be absent from the volume even before the new workload starts.
  await assert.rejects(readFile(join(retained, "oce/revisions")), { code: "ENOENT" });
  await rm(runtimeRoot, { recursive: true });
  assert.equal(launch(retained, runtimeRoot).status, 0);
  assert.equal(await readFile(join(home, "workspace/USER.md"), "utf8"), "retained workspace");
  assert.equal(
    await readFile(join(home, ".codex/sessions/thread.jsonl"), "utf8"),
    "retained session",
  );
  assert.equal(await readFile(join(state, "device.json"), "utf8"), "paired identity");
  await assert.rejects(readFile(join(home, "revision-only.json")), { code: "ENOENT" });
  assert.equal((await stat(state)).mode & 0o777, 0o700);
  assert.equal((await stat(join(home, "tmp"))).mode & 0o777, 0o700);
  // A lost startup acknowledgement can repeat preparation without replacing data.
  assert.equal(launch(retained, runtimeRoot).status, 0);
  assert.equal(await readFile(join(home, "workspace/USER.md"), "utf8"), "retained workspace");
});

test("managed native bootstrap refuses a replaceable PVC root before touching retained state", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oce-managed-root-mode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const retained = join(root, "sandbox");
  const runtimeRoot = join(root, "runtime");
  await mkdir(retained);
  for (const mode of [0o770, 0o777]) {
    await chmod(retained, mode);
    const result = launch(retained, runtimeRoot);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /writable without sticky protection/);
    await assert.rejects(stat(join(retained, "oce")), { code: "ENOENT" });
    await assert.rejects(stat(runtimeRoot), { code: "ENOENT" });
  }
  // The Codex Harness does not use native worker hosting.
  assert.equal(launch(retained, runtimeRoot, false).status, 0);
});

test("managed native bootstrap refuses an owner indistinguishable from an unmapped UID", async (t) => {
  if (process.platform !== "linux") {
    return t.skip("Linux user namespaces are required");
  }
  const overflow = (await readFile("/proc/sys/kernel/overflowuid", "utf8")).trim();
  // The workload UID now matches stat's placeholder for unmapped owners.
  // Keep the entire filesystem read-only, including the host's sticky /tmp.
  const result = spawnSync(
    "bwrap",
    [
      "--unshare-user",
      "--uid",
      overflow,
      "--gid",
      "0",
      "--ro-bind",
      "/",
      "/",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--",
      ...bootstrapCommand("/tmp", "/opt/oce/managed/private"),
    ],
    { encoding: "utf8" },
  );
  if (
    result.error?.message.includes("ENOENT") ||
    /^bwrap: .*(Operation not permitted|No permissions to create new namespace)/m.test(
      result.stderr ?? "",
    )
  ) {
    return t.skip("bubblewrap or unprivileged user namespaces are unavailable");
  }
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ambiguous owner UID/);
});

test("managed bootstrap refuses symlink ancestors and retained runtime homes from the old layout", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "oce-managed-bootstrap-refusal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const retained = join(root, "sandbox");
  const runtimeRoot = join(root, "runtime");
  const outside = join(root, "outside");
  await mkdir(retained);
  await mkdir(outside);
  await chmod(outside, 0o750);
  await symlink(outside, join(retained, "oce"));
  const result = launch(retained, runtimeRoot);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requires directory ancestors/);
  assert.equal((await stat(outside)).mode & 0o777, 0o750);
  await rm(join(retained, "oce"));
  await mkdir(join(retained, "oce/revisions/previous/home"), { recursive: true });
  const file = join(retained, "oce/revisions/previous/home/keep");
  await writeFile(file, "existing state");
  const conflict = launch(retained, runtimeRoot);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /retained runtime Homes from an older layout/);
  assert.equal(await readFile(file, "utf8"), "existing state");
  await assert.rejects(stat(runtimeRoot), { code: "ENOENT" });
});
