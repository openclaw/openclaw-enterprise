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
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readOpenclawSource } from "../lib/openclaw-source.ts";
import { observeEffectiveResources } from "./hosted-source-build-resources.ts";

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
const git = (cwd: string, args: string[], input?: Buffer) =>
  execFileSync("git", ["-c", "protocol.allow=never", ...args], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    input,
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  }).trim();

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
  workMs: 16_500_000,
  cleanupMs: 300_000,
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

async function prepare() {
  const p = paths();
  assert.equal(enterprise, join(p.workspace, "enterprise"), "Unexpected Enterprise checkout");
  assert.equal(
    git(enterprise, ["rev-parse", "HEAD"]),
    process.env.GITHUB_SHA,
    "Unqualified Enterprise source",
  );
  assert.equal(git(enterprise, ["status", "--porcelain=v1"]), "", "Dirty Enterprise source");
  const source = await identity();
  assert(source.requiredMcpPolicy, "Missing native proof identity");
  const observed = await guard(nativeSourceProofPolicy.workMs + nativeSourceProofPolicy.cleanupMs);
  await mkdir(p.root, { mode: 0o700 });
  await mkdir(join(p.root, "reports"), { mode: 0o700 });
  await writeFile(
    join(p.root, "reports", "admission.json"),
    JSON.stringify({ enterprise: process.env.GITHUB_SHA, source, observed }, null, 2) + "\n",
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
    `NATIVE_PROOF_CONTROL=${p.control}\nNATIVE_PROOF_ROOT=${p.root}\nNATIVE_PROOF_DEADLINE_MS=${Date.now() + nativeSourceProofPolicy.workMs + nativeSourceProofPolicy.cleanupMs}\nCOREPACK_HOME=${p.root}/tools/corepack\nPNPM_HOME=${p.root}/tools/pnpm\nnpm_config_prefix=${p.root}/tools/npm\nPNPM_CONFIG_STORE_DIR=${p.root}/store\nPNPM_CONFIG_CACHE_DIR=${p.root}/cache\nPNPM_CONFIG_PACKAGE_IMPORT_METHOD=clone-or-copy\nPNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false\nPNPM_CONFIG_FROZEN_LOCKFILE=true\nPNPM_CONFIG_CHILD_CONCURRENCY=1\nPNPM_CONFIG_NETWORK_CONCURRENCY=4\nnpm_config_cache=${p.root}/cache/npm\nXDG_CACHE_HOME=${p.root}/cache/xdg\nTMPDIR=${p.root}/tmp\n`,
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
}

async function compose() {
  const p = paths();
  assert.equal(enterprise, p.control);
  const source = await identity();
  const required = source.requiredMcpPolicy;
  assert(required);
  assert.equal(git(p.workspace, ["rev-parse", "HEAD"]), source.commit);
  assert.equal(git(p.workspace, ["status", "--porcelain=v1"]), "");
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
  git(p.workspace, ["apply", "--check", "--index", "-"], patch);
  git(p.workspace, ["apply", "--index", "-"], patch);
  assert.equal(git(p.workspace, ["write-tree"]), required.tree, "Different composed native tree");
  assert.equal(
    git(p.workspace, ["hash-object", "-t", "commit", "-w", "--stdin"], commit),
    required.commit,
  );
  git(p.workspace, ["update-ref", "refs/heads/managed-mcp-native-proof", required.commit]);
  git(p.workspace, ["checkout", "--force", "managed-mcp-native-proof"]);
  assert.equal(git(p.workspace, ["rev-parse", "HEAD^{tree}"]), required.tree);
  assert.equal(git(p.workspace, ["rev-parse", "HEAD^"]), source.commit);
  assert.equal(git(p.workspace, ["status", "--porcelain=v1"]), "");
  assert.equal(hash(await readFile(join(p.workspace, "pnpm-lock.yaml"))), required.lockfileSha256);
  await writeFile(
    join(p.root, "reports", "tool-admission.json"),
    JSON.stringify(
      await guard(Number(process.env.NATIVE_PROOF_DEADLINE_MS) - Date.now()),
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
}

async function nativeScopes() {
  // The unchanged native managed-memory owner creates these exact UUID scopes.
  // Observation is read-only: an unknown or leftover scope is never signaled
  // by this caller and prevents input removal or a successful receipt.
  return execFileSync(
    "systemctl",
    [
      "--user",
      "list-units",
      "--all",
      "--no-legend",
      "--plain",
      "--no-pager",
      "openclaw-check-*.scope",
    ],
    { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024 },
  ).trim();
}

// The unchanged native commands retain ownership of their nested memory
// scopes. The outer service owns ordinary descendants; native scope absence
// and the native owner's successful return are also required before cleanup.
// Raw candidate output never becomes workflow commands.
async function run() {
  const p = paths();
  const source = await identity();
  assert(source.requiredMcpPolicy);
  assert.equal(await nativeScopes(), "", "Pre-existing native memory scope");
  const measurementUnit = `openclaw-native-proof-${randomUUID()}.scope`;
  await writeFile(
    join(p.root, "reports", "measurement.started.json"),
    JSON.stringify({ unit: measurementUnit }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const managerResources = JSON.parse(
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
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      },
    ),
  );
  await settled(measurementUnit);
  await writeFile(
    join(p.root, "reports", "executing-user-manager.json"),
    JSON.stringify(managerResources, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  assert.equal(git(p.workspace, ["rev-parse", "HEAD"]), source.requiredMcpPolicy.commit);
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
      timeout: 30_000,
    }).trim(),
    "12.15.0",
  );
  const bun = await realpath(
    execFileSync("which", ["bun"], { encoding: "utf8", timeout: 30_000 }).trim(),
  );
  assert(bun.startsWith(`${p.root}/`), "Bun is outside private tool custody");
  assert.equal(
    execFileSync(bun, ["--version"], { encoding: "utf8", timeout: 30_000 }).trim(),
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
    const output = execFileSync("ldd", [executable], {
      encoding: "utf8",
      timeout: 30_000,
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
    const remaining = Number(process.env.NATIVE_PROOF_DEADLINE_MS) - Date.now();
    const resource = await guard(remaining);
    assert(
      remaining >= command.seconds * 1000 + nativeSourceProofPolicy.cleanupMs,
      "Incomplete native command deadline",
    );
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
    try {
      code = await new Promise<number | null>((resolveCode, reject) => {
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
            `--property=RuntimeMaxSec=${command.seconds}`,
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
        child.once("error", reject);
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
              execFileSync("systemctl", ["--user", "stop", unit], {
                timeout: 30_000,
                stdio: "ignore",
              });
            } catch {
              /* settlement below */
            }
          }
          if (keep < chunk.length && !exceeded) {
            exceeded = true;
            // Stop only this exact owned service. The final settlement check
            // still runs before any success receipt or cleanup credit.
            try {
              execFileSync("systemctl", ["--user", "stop", unit], {
                timeout: 30_000,
                stdio: "ignore",
              });
            } catch {
              /* checked below */
            }
            return;
          }
        };
        child.stdout.on("data", consume);
        child.stderr.on("data", consume);
        child.once("close", resolveCode);
      });
    } finally {
      await raw.close();
    }
    const state = await settled(unit);
    const remainingNativeScopes = await nativeScopes();
    results.push({
      ...command,
      unit,
      code,
      state: state || "collected",
      resource,
      rawBytes: bytes,
      remainingNativeScopes,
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
      git(p.workspace, [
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
    version: 1,
    enterprise: process.env.GITHUB_SHA,
    run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    source,
    commands: results,
    rawBytes: bytes,
    status: "passed",
    cacheCreditBytes: 0,
  };
  const body = JSON.stringify(receipt, null, 2) + "\n";
  await writeFile(join(p.root, "reports", "PROOF.json"), body, { flag: "wx", mode: 0o600 });
}

async function settled(unit: string) {
  assert(/^openclaw-native-proof-[0-9a-f-]+\.(?:service|scope)$/.test(unit), "Invalid owned unit");
  const text = execFileSync(
    "systemctl",
    [
      "--user",
      "show",
      unit,
      "--property=LoadState",
      "--property=ActiveState",
      "--property=ControlGroup",
    ],
    { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  const fields = Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const split = line.indexOf("=");
        return [line.slice(0, split), line.slice(split + 1)];
      }),
  );
  assert(
    ["not-found", "loaded"].includes(fields.LoadState ?? ""),
    "Unknown native service load state",
  );
  assert(
    ["inactive", "failed"].includes(fields.ActiveState ?? ""),
    "Native service remains active",
  );
  if (fields.ControlGroup) {
    assert(
      fields.ControlGroup.startsWith("/") && resolve(fields.ControlGroup) === fields.ControlGroup,
    );
    try {
      assert.match(
        await readFile(join("/sys/fs/cgroup", fields.ControlGroup, "cgroup.events"), "utf8"),
        /^populated 0$/m,
        "Native descendants remain",
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  return fields.LoadState === "not-found" ? "collected" : fields.ActiveState!;
}

async function cleanup() {
  const p = paths();
  assert.equal(enterprise, p.control);
  const reports = join(p.root, "reports");
  const units = [];
  for (const name of await readdir(reports)) {
    if (!name.endsWith(".started.json")) {
      continue;
    }
    const { unit } = JSON.parse(await readFile(join(reports, name), "utf8"));
    assert(/^openclaw-native-proof-[0-9a-f-]+\.(?:service|scope)$/.test(unit));
    try {
      execFileSync("systemctl", ["--user", "stop", unit], { timeout: 30_000, stdio: "ignore" });
    } catch (error) {
      assert(
        [1, 5].includes((error as { status?: number }).status ?? -1),
        "Unknown owned-unit stop result",
      );
    }
    units.push({ unit, state: await settled(unit) });
  }
  assert.equal(await realpath(p.root), p.root);
  const root = await lstat(p.root);
  assert(root.isDirectory() && (root.mode & 0o777) === 0o700 && root.uid === process.getuid!());
  assert.equal(await nativeScopes(), "", "Unsettled native memory scope; retain private inputs");
  for (const name of ["store", "cache", "tools", "tmp"]) {
    await rm(join(p.root, name), { recursive: true, force: true });
  }
  const cleanup = {
    units,
    privateInputsRemoved: true,
    nativeWorkspace: "runner-owned checkout; no reclaim credit",
    cacheCreditBytes: 0,
  };
  await writeFile(join(reports, "CLEANUP.json"), JSON.stringify(cleanup, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  let proof;
  try {
    proof = JSON.parse(await readFile(join(reports, "PROOF.json"), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const body = JSON.stringify({ ...proof, cleanup }, null, 2) + "\n";
  assert(Buffer.byteLength(body) <= 256 * 1024, "Native proof receipt exceeds export bound");
  await writeFile(join(reports, "RESULT.json"), body, { flag: "wx", mode: 0o600 });
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `receipt-sha256=${hash(body)}\n`);
  }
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
  assert.equal(receipt.version, 1);
  assert.equal(receipt.status, "passed");
  assert.equal(receipt.enterprise, env.GITHUB_SHA);
  assert.equal(receipt.run, env.GITHUB_RUN_ID);
  assert.equal(receipt.attempt, env.GITHUB_RUN_ATTEMPT);
  assert.deepEqual(receipt.source, source);
  assert.deepEqual(
    receipt.commands.map(
      ({
        id,
        argv,
        seconds,
        code,
        state,
      }: {
        id: string;
        argv: string[];
        seconds: number;
        code: number;
        state: string;
      }) => {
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
      JSON.stringify(await guard(Number(process.env.NATIVE_PROOF_DEADLINE_MS) - Date.now())) + "\n",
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
