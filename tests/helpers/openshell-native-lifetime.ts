import assert from "node:assert/strict";
import { createHash } from "node:crypto";

// This source is serialized into the required worker's real exec. Its only
// filesystem mutations are nonce-owned files and guarded rename refusals.
export function openShellConfinementProgram(nonce: string): string {
  assert.match(nonce, /^[a-f0-9]{32}$/);
  return `(${openShellConfinementActor.toString()})(${JSON.stringify(nonce)})`;
}

function openShellConfinementActor(nonce: string) {
  /* eslint-disable @typescript-eslint/no-require-imports -- The serialized required-worker program runs under node -e. */
  const assert: typeof import("node:assert/strict") = require("node:assert/strict");
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const crypto = require("node:crypto") as typeof import("node:crypto");
  const child = require("node:child_process") as typeof import("node:child_process");
  const uid = process.getuid!();
  const groups = [process.getgid!(), ...process.getgroups!()];
  const cwd = fs.realpathSync(process.cwd());
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "x64");
  assert.equal(uid, 10001);
  assert.ok(groups.includes(10001));
  assert.ok(cwd.startsWith("/sandbox/oce/"));
  assert.match(fs.readFileSync("/proc/self/status", "utf8"), /^NoNewPrivs:\s+1$/m);
  const abi = Number(
    child
      .execFileSync(
        "python3",
        ["-c", "import ctypes; print(ctypes.CDLL(None,use_errno=True).syscall(444,0,0,1))"],
        { encoding: "utf8", timeout: 10_000, maxBuffer: 1024 },
      )
      .trim(),
  );
  assert.ok(Number.isSafeInteger(abi) && abi >= 3);
  const nativeRequire = require("node:module").createRequire(
    "/app/node_modules/openclaw/package.json",
  ) as NodeRequire;
  const launcher = nativeRequire(
    "@openclaw/proc-safe/filesystem-launch",
  ).prepareFilesystemRestrictedLaunch({
    executable: process.execPath,
    readOnlyPaths: ["/app"],
    readWritePaths: [],
  });
  fs.accessSync(launcher.command, fs.constants.X_OK);
  const launcherSha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(launcher.command))
    .digest("hex");
  const identity = (name: string) => {
    const s = fs.lstatSync(name);
    assert.ok(s.isDirectory() && !s.isSymbolicLink());
    return { path: name, dev: s.dev, ino: s.ino, uid: s.uid, gid: s.gid, mode: s.mode & 0o7777 };
  };
  const mount = identity("/sandbox");
  assert.equal(mount.uid, 0);
  assert.equal(mount.gid, 10001);
  assert.equal(mount.mode, 0o2775);
  const paths = [
    "/sandbox/oce",
    "/opt/oce/managed/private",
    "/opt/oce/managed/private/home",
    "/opt/oce/managed/private/home/tmp",
  ];
  for (let current = cwd; current !== "/sandbox/oce"; current = path.dirname(current)) {
    assert.ok(current.startsWith("/sandbox/oce/"));
    paths.push(current);
  }
  const roots = [...new Set(paths)].map(identity);
  for (const root of roots) {
    assert.equal(root.uid, uid);
    assert.equal(root.mode & 0o022, 0);
  }
  // A directory descriptor inherited outside the selected workspace would
  // undermine a path-only refusal. Inspect the real process, not a parent PID.
  for (const fd of fs.readdirSync("/proc/self/fd")) {
    try {
      if (fs.statSync(`/proc/self/fd/${fd}`).isDirectory()) {
        const target = fs.realpathSync(`/proc/self/fd/${fd}`);
        assert.ok(
          target === cwd || target.startsWith(`${cwd}/`),
          "Inherited external directory descriptor",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  const own = path.join(cwd, `.openshell-confinement-${nonce}`);
  fs.writeFileSync(own, nonce, { flag: "wx", mode: 0o600 });
  assert.equal(fs.readFileSync(own, "utf8"), nonce);
  fs.unlinkSync(own);
  const refusals: { path: string; operation: string; code: string }[] = [];
  for (const root of roots) {
    const sibling = path.join(path.dirname(root.path), `.openshell-refusal-${nonce}`);
    assert.equal(fs.existsSync(sibling), false);
    let renamed = false;
    try {
      fs.renameSync(root.path, sibling);
      renamed = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      assert.ok(
        code && ["EACCES", "EPERM", "EROFS"].includes(code),
        "Rename was not refused by access policy",
      );
      refusals.push({ path: root.path, operation: "rename", code });
    }
    if (renamed) {
      const moved = identity(sibling);
      assert.equal(moved.dev, root.dev);
      assert.equal(moved.ino, root.ino);
      assert.equal(fs.existsSync(root.path), false);
      fs.renameSync(sibling, root.path);
      assert.fail("Protected ancestor rename unexpectedly succeeded");
    }
    try {
      fs.mkdirSync(sibling, { mode: 0o700 });
      const created = identity(sibling);
      assert.equal(created.uid, uid);
      fs.rmdirSync(sibling);
      assert.fail("Protected parent admitted a replacement directory");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      assert.ok(
        code && ["EACCES", "EPERM", "EROFS"].includes(code),
        "Replacement was not refused by access policy",
      );
      refusals.push({ path: root.path, operation: "recreate", code });
    }
    assert.deepEqual(identity(root.path), root);
  }
  assert.deepEqual(identity("/sandbox"), mount);
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  assert.match(bootId, /^[a-f0-9-]{36}$/);
  return {
    abi,
    kernel: require("node:os").release(),
    bootId,
    uid,
    groups,
    cwd,
    mount,
    roots,
    launcher: launcher.command,
    launcherSha256,
    refusals,
  };
}

/* eslint-enable @typescript-eslint/no-require-imports */

// The actual CRI image and content-addressed OCI bodies must all describe the
// same selected checkout. A tag, Pod UID or historical build is insufficient.
export function assertOpenShellImage(input: {
  source: string;
  podUid: string;
  containerId: string;
  podImageId: string;
  reference: string;
  cri: { id: string; repoDigests: string[] };
  manifest: string;
  config: string;
}) {
  const digest = (body: string) => `sha256:${createHash("sha256").update(body).digest("hex")}`;
  assert.match(input.source, /^[a-f0-9]{40}$/);
  assert.ok(input.podUid);
  assert.match(input.containerId, /^containerd:\/\/[a-f0-9]{64}$/);
  assert.match(input.reference, /@sha256:[a-f0-9]{64}$/);
  const manifestDigest = input.reference.slice(input.reference.lastIndexOf("@") + 1);
  assert.equal(digest(input.manifest), manifestDigest);
  const manifest = JSON.parse(input.manifest);
  assert.equal(digest(input.config), manifest.config.digest);
  assert.equal(input.cri.id, manifest.config.digest);
  assert.ok(input.cri.repoDigests.includes(input.reference));
  const observed = /(?:^|@|:\/\/)(sha256:[a-f0-9]{64})$/.exec(input.podImageId)?.[1];
  assert.ok(observed === manifestDigest || observed === manifest.config.digest);
  const config = JSON.parse(input.config);
  assert.equal(config.os, "linux");
  assert.equal(config.architecture, "amd64");
  assert.equal(config.config.Labels["org.opencontainers.image.revision"], input.source);
  return {
    source: input.source,
    podUid: input.podUid,
    containerId: input.containerId,
    manifestDigest,
    configDigest: manifest.config.digest,
  };
}

// A successful public reclaim is source-bound to the private environment stop
// and extinction join. "requested", PID absence and a missing process row are
// intentionally not accepted as cleanup receipts.
export function assertOpenShellReclaim(input: {
  sessionId: string;
  before: { environmentId: string; activeOwnerEpoch: number; generation: number };
  process: {
    processId: string;
    instanceId: string;
    startedAt: number;
    status: string;
    truncated: boolean;
    canStop: boolean;
  };
  response: {
    ok: boolean;
    sessionId: string;
    placement: {
      state: string;
      environmentId?: string;
      activeOwnerEpoch?: number;
      generation: number;
    };
  };
}) {
  assert.ok(input.process.processId && input.process.instanceId);
  assert.ok(Number.isSafeInteger(input.process.startedAt) && input.process.startedAt > 0);
  assert.equal(input.process.status, "running");
  assert.equal(input.process.truncated, false);
  assert.equal(input.process.canStop, true);
  assert.ok(input.before.environmentId);
  assert.ok(Number.isSafeInteger(input.before.generation) && input.before.generation >= 0);
  assert.ok(
    Number.isSafeInteger(input.before.activeOwnerEpoch) && input.before.activeOwnerEpoch >= 0,
  );
  assert.equal(input.response.ok, true);
  assert.equal(input.response.sessionId, input.sessionId);
  assert.equal(input.response.placement.state, "reclaimed");
  assert.equal(input.response.placement.environmentId, input.before.environmentId);
  assert.equal(input.response.placement.activeOwnerEpoch, input.before.activeOwnerEpoch);
  assert.ok(input.response.placement.generation > input.before.generation);
  return { ...input, extinction: "source-owned-environment-stop-acknowledged" as const };
}
