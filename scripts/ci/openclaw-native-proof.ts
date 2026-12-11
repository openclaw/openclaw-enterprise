import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { writeSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readOpenclawSource } from "../lib/openclaw-source.ts";
import { observeEffectiveResources } from "./hosted-source-build-resources.ts";
import {
  NativeProofDeadline,
  nativeProofDurations,
  nativeProofWindow,
  validateNativeProofWindow,
  validateNativeProofCompletion,
  settleNativeProofUnit,
  stopNativeProofUnit,
  cleanupNativeProofUnits,
  removeNativeProofPath,
  readNativeProofScopes,
  type NativeProofWindow,
  type NativeProofCompletion,
} from "./openclaw-native-proof-deadline.ts";

const GiB = 1024 ** 3;
const enterprise = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const identity = () => readOpenclawSource(join(enterprise, "deploy/runtime/openclaw-source.json"));
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const gitEnv = {
  ...process.env,
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
};
const git = (deadline: NativeProofDeadline, cwd: string, args: string[], input?: Buffer) =>
  deadline.observe(() =>
    execFileSync("git", ["-c", "protocol.allow=never", ...args], {
      cwd,
      env: gitEnv,
      encoding: "utf8",
      input,
      timeout: deadline.remaining(120_000),
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
    }).trim(),
  );

// Complete cold reservations: source/Git 2, tools 2, compressed inputs 2,
// content store 6, project-private virtual store 6, build/check outputs 8,
// temporary transfer 3, reports .5, cleanup .5 GiB. No cache or reflink credit.
export const nativeSourceProofPolicy = {
  bytes: 30 * GiB,
  inodes: 1_600_000,
  protectedBytes: 4 * GiB,
  marginBytes: 4 * GiB,
  protectedInodes: 50_000,
  marginInodes: 50_000,
  memoryBytes: 10 * GiB,
  cpus: 4,
  pids: 1152,
  ...nativeProofDurations,
  rawBytes: 512 * 1024 * 1024,
  cacheCreditBytes: 0,
} as const;

export function evaluateNativeSourceProof(
  actual: {
    availableBytes: number;
    availableInodes: number;
    memoryAvailable: number;
    cpusAvailable: number;
    pidsAvailable?: number;
    remainingMs: number;
  },
  remaining = { bytes: nativeSourceProofPolicy.bytes, inodes: nativeSourceProofPolicy.inodes },
) {
  for (const value of Object.values(actual)) {
    assert(Number.isSafeInteger(value) && value >= 0, "Unknown native proof capacity");
  }
  assert(remaining.bytes >= 0 && remaining.bytes <= nativeSourceProofPolicy.bytes);
  assert(remaining.inodes >= 0 && remaining.inodes <= nativeSourceProofPolicy.inodes);
  assert(
    actual.availableBytes >=
      remaining.bytes +
        nativeSourceProofPolicy.protectedBytes +
        nativeSourceProofPolicy.marginBytes,
    "Insufficient complete native proof storage",
  );
  assert(
    actual.availableInodes >=
      remaining.inodes +
        nativeSourceProofPolicy.protectedInodes +
        nativeSourceProofPolicy.marginInodes,
    "Insufficient native proof inodes",
  );
  assert(
    actual.memoryAvailable >= nativeSourceProofPolicy.memoryBytes,
    "Insufficient native proof memory",
  );
  assert(actual.cpusAvailable >= nativeSourceProofPolicy.cpus, "Insufficient native proof CPUs");
  assert(
    actual.pidsAvailable !== undefined && actual.pidsAvailable >= nativeSourceProofPolicy.pids,
    "Insufficient native proof PIDs",
  );
  assert(
    actual.remainingMs >= nativeSourceProofPolicy.cleanupMs,
    "Native proof cleanup reserve exhausted",
  );
}

function paths() {
  assert(
    process.env.GITHUB_ACTIONS === "true" &&
      ["github-hosted", "self-hosted"].includes(process.env.RUNNER_ENVIRONMENT ?? "") &&
      /^blacksmith-4vcpu-ubuntu-2404-[a-z0-9-]+$/.test(process.env.RUNNER_NAME ?? "") &&
      process.env.GITHUB_JOB === "native-source-proof",
    "The selected native-proof runner is required",
  );
  assert(process.platform === "linux" && process.arch === "x64", "Native proof requires Linux x64");
  assert(
    /^\d+$/.test(process.env.GITHUB_RUN_ID ?? "") &&
      /^\d+$/.test(process.env.GITHUB_RUN_ATTEMPT ?? ""),
  );
  const temp = resolve(process.env.RUNNER_TEMP!);
  const workspace = resolve(process.env.GITHUB_WORKSPACE!);
  const suffix = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
  return {
    temp,
    workspace,
    control: join(temp, `native-proof-enterprise-${suffix}`),
    root: join(temp, `native-proof-${suffix}`),
  };
}

async function guard(remainingMs: number) {
  const p = paths();
  // This route keeps every private source/tool/store/temp/report root on one
  // real filesystem. A split mount requires its own complete reviewed budget.
  const roots = await Promise.all(
    [p.temp, p.workspace].map(async (path) => ({
      path: await realpath(path),
      stat: await lstat(path),
      fs: await statfs(path),
    })),
  );
  assert(
    roots.every((root) => root.stat.isDirectory() && !root.stat.isSymbolicLink()),
    "Untrusted native proof root",
  );
  assert(
    roots.every((root) => root.stat.dev === roots[0]!.stat.dev),
    "Native proof roots span filesystems",
  );
  const fs = roots[0]!.fs;
  const resources = await observeEffectiveResources(undefined, undefined, true);
  const pressure = await readFile("/proc/pressure/memory", "utf8");
  assert(
    /^some avg10=\d+\.\d+ avg60=\d+\.\d+ avg300=\d+\.\d+ total=\d+$/m.test(pressure) &&
      /^full avg10=\d+\.\d+ avg60=\d+\.\d+ avg300=\d+\.\d+ total=\d+$/m.test(pressure),
    "Unknown native memory pressure",
  );
  const actual = {
    availableBytes: fs.bavail * fs.bsize,
    availableInodes: fs.ffree,
    ...resources,
    remainingMs,
  };
  // Requiring the whole cold reservation again is conservative. It never
  // credits an unmeasured cache, cleanup, hard link, or prior allocation.
  evaluateNativeSourceProof(actual);
  return { actual, pressure, device: roots[0]!.stat.dev, policy: nativeSourceProofPolicy };
}

async function proofDeadlines() {
  const p = paths();
  const admission = JSON.parse(await readFile(join(p.root, "reports", "admission.json"), "utf8"));
  const window = admission.deadlines as NativeProofWindow;
  validateNativeProofWindow(window);
  assert.equal(admission.enterprise, process.env.GITHUB_SHA);
  assert.equal(String(window.workDeadlineMs), process.env.NATIVE_PROOF_WORK_DEADLINE_MS);
  assert.equal(String(window.cleanupDeadlineMs), process.env.NATIVE_PROOF_DEADLINE_MS);
  return {
    work: new NativeProofDeadline(window, "work"),
    cleanup: new NativeProofDeadline(window, "cleanup"),
  };
}

async function prepare() {
  const p = paths();
  const deadlines = nativeProofWindow();
  const work = new NativeProofDeadline(deadlines, "work");
  assert.equal(enterprise, join(p.workspace, "enterprise"), "Unexpected Enterprise checkout");
  assert.equal(
    git(work, enterprise, ["rev-parse", "HEAD"]),
    process.env.GITHUB_SHA,
    "Unqualified Enterprise source",
  );
  assert.equal(git(work, enterprise, ["status", "--porcelain=v1"]), "", "Dirty Enterprise source");
  const source = await identity();
  assert(source.requiredMcpPolicy, "Missing native proof identity");
  const observed = await work.wait(() =>
    guard(work.remaining() + nativeSourceProofPolicy.cleanupMs),
  );
  await mkdir(p.root, { mode: 0o700 });
  await mkdir(join(p.root, "reports"), { mode: 0o700 });
  await writeFile(
    join(p.root, "reports", "admission.json"),
    JSON.stringify({ enterprise: process.env.GITHUB_SHA, source, observed, deadlines }, null, 2) +
      "\n",
    { flag: "wx", mode: 0o600 },
  );
  // Preserve the actual Enterprise controller source outside the native
  // checkout. The next ordinary checkout can then own the complete workspace.
  assert.equal(
    (await lstat(enterprise)).dev,
    (await lstat(p.temp)).dev,
    "Cross-device source transfer",
  );
  await rename(enterprise, p.control);
  assert(process.env.GITHUB_ENV);
  await appendFile(
    process.env.GITHUB_ENV,
    `NATIVE_PROOF_CONTROL=${p.control}\nNATIVE_PROOF_ROOT=${p.root}\nNATIVE_PROOF_WORK_DEADLINE_MS=${deadlines.workDeadlineMs}\nNATIVE_PROOF_DEADLINE_MS=${deadlines.cleanupDeadlineMs}\nCOREPACK_HOME=${p.root}/tools/corepack\nPNPM_HOME=${p.root}/tools/pnpm\nnpm_config_prefix=${p.root}/tools/npm\nPNPM_CONFIG_STORE_DIR=${p.root}/store\nPNPM_CONFIG_CACHE_DIR=${p.root}/cache\nPNPM_CONFIG_PACKAGE_IMPORT_METHOD=clone-or-copy\nPNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false\nPNPM_CONFIG_FROZEN_LOCKFILE=true\nPNPM_CONFIG_CHILD_CONCURRENCY=1\nPNPM_CONFIG_NETWORK_CONCURRENCY=4\nnpm_config_cache=${p.root}/cache/npm\nXDG_CACHE_HOME=${p.root}/cache/xdg\nTMPDIR=${p.root}/tmp\n`,
  );
  for (const path of [
    "tmp",
    "tools",
    "tools/npm",
    "tools/pnpm",
    "tools/corepack",
    "store",
    "cache",
  ]) {
    await mkdir(join(p.root, path), { recursive: true, mode: 0o700 });
  }
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `source-commit=${source.commit}\n`);
  }
  if (process.env.GITHUB_PATH) {
    await appendFile(process.env.GITHUB_PATH, `${p.root}/tools/npm/bin\n${p.root}/tools/pnpm\n`);
  }
  work.checkpoint();
}

async function compose() {
  const p = paths();
  const { work } = await proofDeadlines();
  work.checkpoint();
  assert.equal(enterprise, p.control);
  const source = await identity();
  const required = source.requiredMcpPolicy;
  assert(required);
  assert.equal(git(work, p.workspace, ["rev-parse", "HEAD"]), source.commit);
  assert.equal(git(work, p.workspace, ["status", "--porcelain=v1"]), "");
  const patch = await readFile(
    join(enterprise, "deploy/runtime/openclaw-required-mcp-policy.patch"),
  );
  const commit = await readFile(
    join(enterprise, "deploy/runtime/openclaw-required-mcp-policy.commit"),
  );
  assert.equal(hash(patch), required.patchSha256);
  assert.equal(hash(commit), required.commitSha256);
  assert.equal(
    createHash("sha1").update(`commit ${commit.length}\0`).update(commit).digest("hex"),
    required.commit,
  );
  assert(commit.toString().startsWith(`tree ${required.tree}\nparent ${source.commit}\n`));
  git(work, p.workspace, ["apply", "--check", "--index", "-"], patch);
  git(work, p.workspace, ["apply", "--index", "-"], patch);
  assert.equal(
    git(work, p.workspace, ["write-tree"]),
    required.tree,
    "Different composed native tree",
  );
  assert.equal(
    git(work, p.workspace, ["hash-object", "-t", "commit", "-w", "--stdin"], commit),
    required.commit,
  );
  git(work, p.workspace, ["update-ref", "refs/heads/managed-mcp-native-proof", required.commit]);
  git(work, p.workspace, ["checkout", "--force", "managed-mcp-native-proof"]);
  assert.equal(git(work, p.workspace, ["rev-parse", "HEAD^{tree}"]), required.tree);
  assert.equal(git(work, p.workspace, ["rev-parse", "HEAD^"]), source.commit);
  assert.equal(git(work, p.workspace, ["status", "--porcelain=v1"]), "");
  assert.equal(hash(await readFile(join(p.workspace, "pnpm-lock.yaml"))), required.lockfileSha256);
  await writeFile(
    join(p.root, "reports", "tool-admission.json"),
    JSON.stringify(
      await work.wait(() => guard(work.remaining() + nativeSourceProofPolicy.cleanupMs)),
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  await writeFile(
    join(p.root, "reports", "source.json"),
    JSON.stringify(
      { source, tree: required.tree, parent: source.commit, enterprise: process.env.GITHUB_SHA },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  work.checkpoint();
}

async function nativeScopes(deadline: NativeProofDeadline) {
  // The unchanged native owner retains its exact UUID scopes. Never signal an
  // unknown nested unit; incomplete or late observation prevents success.
  return readNativeProofScopes(deadline);
}

// The unchanged native commands retain ownership of their nested memory
// scopes. The outer service owns ordinary descendants; native scope absence
// and the native owner's successful return are also required before cleanup.
// Raw candidate output never becomes workflow commands.
async function run() {
  const p = paths();
  const source = await identity();
  const { work, cleanup: cleanupDeadline } = await proofDeadlines();
  assert(source.requiredMcpPolicy);
  assert.equal(await nativeScopes(work), "", "Pre-existing native memory scope");
  const measurementUnit = `openclaw-native-proof-${randomUUID()}.scope`;
  await writeFile(
    join(p.root, "reports", "measurement.started.json"),
    JSON.stringify({ unit: measurementUnit }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const managerResources = JSON.parse(
    work.observe(() =>
      execFileSync(
        "systemd-run",
        [
          "--user",
          "--scope",
          "--collect",
          "--quiet",
          `--unit=${measurementUnit}`,
          "--",
          process.execPath,
          fileURLToPath(import.meta.url),
          "measure",
        ],
        {
          cwd: p.workspace,
          env: process.env,
          encoding: "utf8",
          timeout: work.remaining(30_000),
          maxBuffer: 1024 * 1024,
        },
      ),
    ),
  );
  await settleNativeProofUnit(measurementUnit, work);
  await writeFile(
    join(p.root, "reports", "executing-user-manager.json"),
    JSON.stringify(managerResources, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  assert.equal(git(work, p.workspace, ["rev-parse", "HEAD"]), source.requiredMcpPolicy.commit);
  assert.equal(
    hash(await readFile(join(p.workspace, "pnpm-lock.yaml"))),
    source.requiredMcpPolicy.lockfileSha256,
  );
  assert.equal(process.versions.node, "24.22.1");
  assert.equal(process.env.PNPM_CONFIG_PACKAGE_IMPORT_METHOD, "clone-or-copy");
  assert.equal(process.env.PNPM_CONFIG_STORE_DIR, join(p.root, "store"));
  assert.equal(process.env.PNPM_CONFIG_CACHE_DIR, join(p.root, "cache"));
  const tools = JSON.parse(
    await readFile(join(enterprise, "deploy/runtime/openclaw-native-proof-tools.json"), "utf8"),
  );
  assert.equal(
    hash(await readFile(process.execPath)),
    tools.node.sha256,
    "Unqualified Node executable",
  );
  const corepack = await realpath(process.env.COREPACK_HOME!);
  assert(corepack.startsWith(`${p.root}/`), "Package manager is outside private tool custody");
  const wrapper = join(corepack, "v1", "pnpm", tools.pnpm.version);
  for (const file of tools.pnpm.wrapperFiles) {
    work.checkpoint();
    const path = join(wrapper, file.path);
    assert(path.startsWith(`${wrapper}/`));
    const info = await lstat(path);
    assert(
      info.isFile() &&
        !info.isSymbolicLink() &&
        info.size === file.bytes &&
        (info.mode & 0o777) === file.mode,
      "Changed pnpm wrapper member",
    );
    assert.equal(hash(await readFile(path)), file.sha256, "Changed pnpm wrapper member");
    work.checkpoint();
  }
  const launcher = await import(pathToFileURL(join(wrapper, "native-binary.mjs")).href);
  const binary = await realpath(launcher.resolveInstalledBinary());
  assert(
    binary.startsWith(`${wrapper}/node_modules/@pnpm/exe.linux-x64/`),
    "Unexpected pnpm native selection",
  );
  assert.equal((await lstat(binary)).size, tools.pnpm.nativeBytes);
  assert.equal(hash(await readFile(binary)), tools.pnpm.nativeSha256, "Changed pnpm executable");
  assert.equal(
    execFileSync(binary, ["--version"], {
      cwd: p.workspace,
      encoding: "utf8",
      timeout: work.remaining(30_000),
    }).trim(),
    "12.15.0",
  );
  const bun = await realpath(
    execFileSync("which", ["bun"], { encoding: "utf8", timeout: work.remaining(30_000) }).trim(),
  );
  assert(bun.startsWith(`${p.root}/`), "Bun is outside private tool custody");
  assert.equal(
    execFileSync(bun, ["--version"], { encoding: "utf8", timeout: work.remaining(30_000) }).trim(),
    "1.4.4",
  );
  const bunIdentity = {
    path: bun,
    sha256: hash(await readFile(bun)),
    version: "1.4.4",
    owner: "exact native setup-node-env action",
  };
  const loaders = [];
  for (const executable of [process.execPath, binary, bun]) {
    work.checkpoint();
    const output = execFileSync("ldd", [executable], {
      encoding: "utf8",
      timeout: work.remaining(30_000),
      maxBuffer: 1024 * 1024,
    });
    assert(!output.includes("not found"), "Missing tool loader dependency");
    const libraries = [
      ...new Set([...output.matchAll(/(?:=>\s+|^\s*)(\/\S+)\s+\(/gm)].map((match) => match[1]!)),
    ];
    assert(libraries.length > 0, "Unobserved executable loader closure");
    loaders.push({
      executable,
      outputSha256: hash(output),
      libraries: await Promise.all(
        libraries.map(async (path) => ({
          path: await realpath(path),
          sha256: hash(await readFile(path)),
        })),
      ),
    });
    work.checkpoint();
  }
  await writeFile(
    join(p.root, "reports", "tools.json"),
    JSON.stringify(
      {
        tools: {
          node: tools.node,
          pnpm: { version: tools.pnpm.version, nativeSha256: tools.pnpm.nativeSha256 },
        },
        bun: bunIdentity,
        loaders,
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const plan = JSON.parse(
    await readFile(join(enterprise, "deploy/runtime/openclaw-native-proof.json"), "utf8"),
  ) as { commands: { id: string; argv: string[]; seconds: number }[] };
  const results: unknown[] = [];
  let bytes = 0;
  for (const command of plan.commands) {
    const resource = await work.wait(() =>
      guard(work.remaining() + nativeSourceProofPolicy.cleanupMs),
    );
    assert(work.remaining() >= command.seconds * 1000, "Incomplete native command deadline");
    const unit = `openclaw-native-proof-${randomUUID()}.service`;
    const raw = await open(join(p.root, "reports", `${command.id}.raw`), "wx", 0o600);
    await writeFile(
      join(p.root, "reports", `${command.id}.started.json`),
      JSON.stringify({ unit, command, resource, at: new Date().toISOString() }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    const inherited = [
      "PATH",
      "HOME",
      "USER",
      "LANG",
      "LC_ALL",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "CI",
      "GITHUB_ACTIONS",
      "GITHUB_WORKSPACE",
      "RUNNER_OS",
      "RUNNER_ARCH",
      "COREPACK_HOME",
      "COREPACK_ENABLE_NETWORK",
      "PNPM_HOME",
      "npm_config_prefix",
      "npm_config_cache",
      "PNPM_CONFIG_STORE_DIR",
      "PNPM_CONFIG_CACHE_DIR",
      "PNPM_CONFIG_PACKAGE_IMPORT_METHOD",
      "PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN",
      "PNPM_CONFIG_FROZEN_LOCKFILE",
      "PNPM_CONFIG_CHILD_CONCURRENCY",
      "PNPM_CONFIG_NETWORK_CONCURRENCY",
      "XDG_CACHE_HOME",
      "TMPDIR",
    ].flatMap((key) =>
      process.env[key] === undefined ? [] : [`--setenv=${key}=${process.env[key]}`],
    );
    let exceeded = false;
    let captureError: unknown;
    let code: number | null;
    let ownedChild: ReturnType<typeof spawn> | undefined;
    let childClosed: Promise<number | null> | undefined;
    let workTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      code = await work.wait(() => {
        const child = spawn(
          "systemd-run",
          [
            "--user",
            "--wait",
            "--pipe",
            "--collect",
            "--quiet",
            "--service-type=exec",
            `--unit=${unit}`,
            "--property=KillMode=control-group",
            "--property=MemoryMax=8589934592",
            "--property=MemorySwapMax=0",
            "--property=TasksMax=1024",
            "--property=OOMPolicy=kill",
            `--property=RuntimeMaxSec=${work.remaining(command.seconds * 1000)}ms`,
            `--working-directory=${p.workspace}`,
            ...inherited,
            "--setenv=COREPACK_ENABLE_NETWORK=0",
            "--",
            ...(command.argv[0] === "pnpm"
              ? [process.execPath, join(wrapper, "bin/pnpm.mjs"), ...command.argv.slice(1)]
              : command.argv),
          ],
          { cwd: p.workspace, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
        );
        ownedChild = child;
        childClosed = new Promise<number | null>((resolveCode, reject) => {
          child.once("error", reject);
          child.once("close", resolveCode);
        });
        workTimer = setTimeout(
          () => {
            exceeded = true;
            try {
              stopNativeProofUnit(unit, cleanupDeadline);
            } catch (error) {
              captureError = error;
            }
            child.kill("SIGTERM");
          },
          work.remaining(command.seconds * 1000),
        );
        const consume = (chunk: Buffer) => {
          const keep = Math.max(
            0,
            Math.min(chunk.length, nativeSourceProofPolicy.rawBytes - bytes),
          );
          try {
            let written = 0;
            while (written < keep) {
              written += writeSync(raw.fd, chunk.subarray(written, keep));
            }
            bytes += keep;
          } catch (error) {
            captureError = error;
            try {
              stopNativeProofUnit(unit, cleanupDeadline);
            } catch {
              /* settlement below */
            }
          }
          if (keep < chunk.length && !exceeded) {
            exceeded = true;
            // Stop only this exact owned service. The final settlement check
            // still runs before any success receipt or cleanup credit.
            try {
              stopNativeProofUnit(unit, cleanupDeadline);
            } catch {
              /* checked below */
            }
            return;
          }
        };
        child.stdout.on("data", consume);
        child.stderr.on("data", consume);
        return childClosed;
      });
    } catch (error) {
      clearTimeout(workTimer);
      // Reap only the held direct controller. Its exact service and kernel
      // descendants still belong to the shared cleanup deadline/settlement.
      try {
        stopNativeProofUnit(unit, cleanupDeadline);
        if (ownedChild && ownedChild.exitCode === null && ownedChild.signalCode === null) {
          ownedChild.kill("SIGKILL");
        }
        if (childClosed) {
          await cleanupDeadline.wait(() => childClosed!);
        }
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          "Native command custody is indeterminate",
          { cause: settlementError },
        );
      }
      throw error;
    } finally {
      clearTimeout(workTimer);
      await cleanupDeadline.wait(() => raw.close());
    }
    work.checkpoint();
    const state = await settleNativeProofUnit(unit, work);
    const remainingNativeScopes = await nativeScopes(work);
    results.push({
      ...command,
      unit,
      code,
      state: state || "collected",
      resource,
      rawBytes: bytes,
      remainingNativeScopes,
      completed: work.checkpoint(),
    });
    await writeFile(
      join(p.root, "reports", "commands.json"),
      JSON.stringify(results, null, 2) + "\n",
      { mode: 0o600 },
    );
    assert.equal(remainingNativeScopes, "", "Native memory scope remains; retain inputs");
    assert(
      !captureError && !exceeded && code === 0,
      `Native ${command.id} failed; retain the complete partial`,
    );
    assert.equal(
      git(work, p.workspace, [
        "diff",
        "HEAD",
        "--",
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
      ]),
      "",
      "Normal native input changed",
    );
  }
  const receipt = {
    kind: "openclaw-normal-native-proof",
    version: 2,
    deadlines: work.window,
    enterprise: process.env.GITHUB_SHA,
    run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    source,
    commands: results,
    rawBytes: bytes,
    status: "passed",
    cacheCreditBytes: 0,
  };
  const body = work.observe(() => JSON.stringify(receipt, null, 2) + "\n");
  await work.wait(() =>
    writeFile(join(p.root, "reports", "PROOF.json"), body, {
      flag: "wx",
      mode: 0o600,
      signal: AbortSignal.timeout(work.remaining()),
    }),
  );
  const completion = { proofSha256: hash(body), completed: work.checkpoint() };
  await work.wait(() =>
    writeFile(join(p.root, "reports", "WORK-COMPLETED.json"), JSON.stringify(completion) + "\n", {
      flag: "wx",
      mode: 0o600,
      signal: AbortSignal.timeout(work.remaining()),
    }),
  );
}

export async function publishNativeProofReceipt(
  reports: string,
  receipt: unknown,
  deadline: NativeProofDeadline,
  output: string,
  io = { write: writeFile, read: readFile, rename, append: appendFile },
) {
  const body = deadline.observe(() => JSON.stringify(receipt, null, 2) + "\n");
  assert(Buffer.byteLength(body) <= 256 * 1024, "Native proof receipt exceeds export bound");
  const pending = join(reports, "RESULT.pending.json");
  const final = join(reports, "RESULT.json");
  await deadline.wait(() =>
    io.write(pending, body, {
      flag: "wx",
      mode: 0o600,
      signal: AbortSignal.timeout(deadline.remaining()),
    }),
  );
  assert.equal(hash(await deadline.wait(() => io.read(pending))), hash(body));
  await deadline.wait(() => io.rename(pending, final));
  const completed = deadline.checkpoint();
  const result = `receipt-sha256=${hash(body)}\nreceipt-completed-at-ms=${completed.atMs}\nreceipt-elapsed-ms=${completed.elapsedMs}\n`;
  await deadline.wait(() => io.append(output, result));
  deadline.checkpoint();
}

async function cleanup() {
  const p = paths();
  assert.equal(enterprise, p.control);
  const { cleanup: deadline } = await proofDeadlines();
  const started = deadline.checkpoint();
  const reports = join(p.root, "reports");
  const owned = [];
  for (const name of await deadline.wait(() => readdir(reports))) {
    if (!name.endsWith(".started.json")) {
      continue;
    }
    const { unit } = JSON.parse(await deadline.wait(() => readFile(join(reports, name), "utf8")));
    owned.push(unit);
  }
  const units = await cleanupNativeProofUnits(owned, deadline);
  assert.equal(await deadline.wait(() => realpath(p.root)), p.root);
  const root = await deadline.wait(() => lstat(p.root));
  assert(root.isDirectory() && (root.mode & 0o777) === 0o700 && root.uid === process.getuid!());
  assert.equal(
    await nativeScopes(deadline),
    "",
    "Unsettled native memory scope; retain private inputs",
  );
  for (const name of ["store", "cache", "tools", "tmp"]) {
    removeNativeProofPath(join(p.root, name), deadline);
  }
  const cleanup = {
    units,
    started,
    completed: deadline.checkpoint(),
    privateInputsRemoved: true,
    nativeWorkspace: "runner-owned checkout; no reclaim credit",
    cacheCreditBytes: 0,
  };
  await deadline.wait(() =>
    writeFile(join(reports, "CLEANUP.json"), JSON.stringify(cleanup, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
      signal: AbortSignal.timeout(deadline.remaining()),
    }),
  );
  let body: string;
  try {
    body = await deadline.wait(() => readFile(join(reports, "PROOF.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      deadline.checkpoint();
      return;
    }
    throw error;
  }
  const proof = JSON.parse(body);
  const witness = JSON.parse(
    await deadline.wait(() => readFile(join(reports, "WORK-COMPLETED.json"), "utf8")),
  );
  assert.equal(witness.proofSha256, hash(body));
  assert.deepEqual(proof.deadlines, deadline.window);
  validateNativeProofCompletion(deadline.window, "work", witness.completed);
  assert(process.env.GITHUB_OUTPUT, "Missing native proof output owner");
  await publishNativeProofReceipt(
    reports,
    { ...proof, workCompleted: witness.completed, cleanup },
    deadline,
    process.env.GITHUB_OUTPUT,
  );
}

export async function verifyNativeSourceProofReceipt(
  path: string,
  expectedHash: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  assert(/^[a-f0-9]{64}$/.test(expectedHash), "Native proof receipt digest required");
  const receiptInfo = await lstat(path);
  assert(
    receiptInfo.isFile() && !receiptInfo.isSymbolicLink() && receiptInfo.size <= 256 * 1024,
    "Invalid native proof receipt file",
  );
  const body = await readFile(path);
  assert.equal(hash(body), expectedHash, "Changed native proof receipt");
  const receipt = JSON.parse(body.toString());
  const source = await identity();
  const plan = JSON.parse(
    await readFile(join(enterprise, "deploy/runtime/openclaw-native-proof.json"), "utf8"),
  );
  assert.equal(receipt.kind, "openclaw-normal-native-proof");
  assert.equal(
    env.NATIVE_SOURCE_PROOF_JOB_RESULT,
    "success",
    "Native proof producer did not succeed",
  );
  assert.equal(receipt.version, 2);
  validateNativeProofWindow(receipt.deadlines);
  validateNativeProofCompletion(receipt.deadlines, "work", receipt.workCompleted);
  validateNativeProofCompletion(receipt.deadlines, "cleanup", receipt.cleanup.started);
  validateNativeProofCompletion(receipt.deadlines, "cleanup", receipt.cleanup.completed);
  assert(
    /^\d+$/.test(env.NATIVE_SOURCE_RECEIPT_COMPLETED_AT_MS ?? "") &&
      /^\d+$/.test(env.NATIVE_SOURCE_RECEIPT_ELAPSED_MS ?? ""),
    "Missing native proof publication timing",
  );
  const published: NativeProofCompletion = {
    atMs: Number(env.NATIVE_SOURCE_RECEIPT_COMPLETED_AT_MS),
    elapsedMs: Number(env.NATIVE_SOURCE_RECEIPT_ELAPSED_MS),
  };
  validateNativeProofCompletion(receipt.deadlines, "cleanup", published);
  for (const key of ["atMs", "elapsedMs"] as const) {
    assert(
      receipt.workCompleted[key] <= receipt.cleanup.started[key],
      "Contradictory work/cleanup timing",
    );
    assert(
      receipt.cleanup.started[key] <= receipt.cleanup.completed[key],
      "Contradictory cleanup timing",
    );
    assert(receipt.cleanup.completed[key] <= published[key], "Contradictory publication timing");
  }
  assert.equal(receipt.status, "passed");
  assert.equal(receipt.enterprise, env.GITHUB_SHA);
  assert.equal(receipt.run, env.GITHUB_RUN_ID);
  assert.equal(receipt.attempt, env.GITHUB_RUN_ATTEMPT);
  assert.deepEqual(receipt.source, source);
  let priorCompletion: NativeProofCompletion = {
    atMs: receipt.deadlines.startedAtMs,
    elapsedMs: 0,
  };
  assert.deepEqual(
    receipt.commands.map(
      ({
        id,
        argv,
        seconds,
        code,
        state,
        completed,
      }: {
        id: string;
        argv: string[];
        seconds: number;
        code: number;
        state: string;
        completed: NativeProofCompletion;
      }) => {
        validateNativeProofCompletion(receipt.deadlines, "work", completed);
        assert(
          completed.atMs >= priorCompletion.atMs &&
            completed.elapsedMs >= priorCompletion.elapsedMs,
          "Contradictory command timing",
        );
        assert(
          completed.atMs <= receipt.workCompleted.atMs &&
            completed.elapsedMs <= receipt.workCompleted.elapsedMs,
        );
        priorCompletion = completed;
        assert.equal(code, 0);
        assert(["collected", "inactive"].includes(state));
        return { id, argv, seconds };
      },
    ),
    plan.commands,
  );
  assert.equal(receipt.cacheCreditBytes, 0);
  assert.equal(receipt.cleanup?.privateInputsRemoved, true);
  assert.equal(receipt.cleanup?.cacheCreditBytes, 0);
  assert(
    receipt.commands.every(
      (command: { remainingNativeScopes: string }) => command.remainingNativeScopes === "",
    ),
  );
  assert.deepEqual(
    receipt.cleanup.units
      .filter(({ unit }: { unit: string }) => unit.endsWith(".service"))
      .map(({ unit, state }: { unit: string; state: string }) => {
        assert(["collected", "inactive", "failed"].includes(state));
        return unit;
      })
      .sort(),
    receipt.commands.map(({ unit }: { unit: string }) => unit).sort(),
  );
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const command = process.argv[2];
  if (command === "measure") {
    process.stdout.write(
      JSON.stringify(
        await (async () => {
          const { work } = await proofDeadlines();
          return work.wait(() => guard(work.remaining() + nativeSourceProofPolicy.cleanupMs));
        })(),
      ) + "\n",
    );
  } else if (command === "prepare") {
    await prepare();
  } else if (command === "compose") {
    await compose();
  } else if (command === "run") {
    await run();
  } else if (command === "cleanup") {
    await cleanup();
  } else if (command === "verify" && process.argv[3] && process.argv[4]) {
    await verifyNativeSourceProofReceipt(process.argv[3], process.argv[4]);
  } else {
    throw new Error(
      "Usage: openclaw-native-proof.ts prepare|compose|run|cleanup|verify <receipt> <sha256>",
    );
  }
}
