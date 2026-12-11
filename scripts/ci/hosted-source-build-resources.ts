import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, statfs, writeFile } from "node:fs/promises";
import { availableParallelism, hostname, release } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { effectiveLaneEnv } from "./prepare-inputs.ts";

const GiB = 1024 ** 3;
export type ResourcePhase = "before-setup" | "before-build";
type Root =
  | "workspace"
  | "store"
  | "tools"
  | "temporary"
  | "docker"
  | "buildkit"
  | "goModules"
  | "goBuild"
  | "corepack"
  | "packageManager"
  | "browser"
  | "systemPackages"
  | "packageDatabase"
  | "aptCache"
  | "systemTemporary";
type Execute = (
  command: string,
  args: string[],
  timeout: number,
  consume?: (bytes: number) => void,
) => Promise<string>;
type Allocation = { id: string; root: Root; bytes: number; inodes: number; setupOnly?: boolean };
type Filesystem = {
  id: string;
  availableBytes: number;
  availableInodes: number;
  capacityBytes: number;
  capacityInodes: number;
};
export type HostedResourceSnapshot = {
  source: string;
  tree: string;
  inputs: string;
  server: string;
  builder: string;
  roots: Record<Root, Filesystem>;
  memoryAvailable: number;
  cpusAvailable: number;
  remainingMs: number;
};

// These are cold-build reservations, not measured free space, cache credit or
// kernel limits. Each allocation has one physical owner; imports are separate
// copies. Changing the source build or QA scenario requires revisiting the list.
// Dockerfile, deploy/runtime/Dockerfile, setup-ci-tools and setup-pnpm-store-cache
// own setup/build. prepare.ts and occdev's Kubernetes launcher own the engine,
// save archives and containerd import. qa-matrix-real owns evidence and cleanup.
export const certificateSourceBuildPolicy = {
  allocations: [
    {
      id: "workspace-install-and-compiler",
      root: "workspace",
      bytes: 8 * GiB,
      inodes: 400_000,
      setupOnly: true,
    },
    { id: "pnpm-store", root: "store", bytes: 6 * GiB, inodes: 400_000, setupOnly: true },
    { id: "go-module-cache", root: "goModules", bytes: 4 * GiB, inodes: 150_000, setupOnly: true },
    { id: "go-build-cache", root: "goBuild", bytes: 4 * GiB, inodes: 150_000, setupOnly: true },
    { id: "corepack-cache", root: "corepack", bytes: GiB, inodes: 25_000, setupOnly: true },
    {
      id: "package-manager-install",
      root: "packageManager",
      bytes: GiB,
      inodes: 25_000,
      setupOnly: true,
    },
    { id: "playwright-browsers", root: "browser", bytes: 2 * GiB, inodes: 50_000, setupOnly: true },
    {
      id: "browser-system-packages",
      root: "systemPackages",
      bytes: 4 * GiB,
      inodes: 100_000,
      setupOnly: true,
    },
    {
      id: "package-database",
      root: "packageDatabase",
      bytes: GiB,
      inodes: 25_000,
      setupOnly: true,
    },
    { id: "apt-downloads", root: "aptCache", bytes: 2 * GiB, inodes: 25_000, setupOnly: true },
    { id: "system-temporary", root: "systemTemporary", bytes: GiB, inodes: 25_000 },
    {
      id: "toolchains-and-browser",
      root: "tools",
      bytes: 4 * GiB,
      inodes: 150_000,
      setupOnly: true,
    },
    {
      id: "build-context-and-setup-temporary",
      root: "temporary",
      bytes: 4 * GiB,
      inodes: 100_000,
      setupOnly: true,
    },
    {
      id: "source-build-layers-and-cache-mounts",
      root: "buildkit",
      bytes: 36 * GiB,
      inodes: 800_000,
    },
    { id: "engine-base-and-built-images", root: "docker", bytes: 12 * GiB, inodes: 250_000 },
    { id: "image-save-archives", root: "temporary", bytes: 8 * GiB, inodes: 10_000 },
    { id: "cluster-content-unpack-and-volumes", root: "docker", bytes: 16 * GiB, inodes: 400_000 },
    { id: "logs-and-results", root: "temporary", bytes: 2 * GiB, inodes: 50_000 },
    { id: "cleanup-and-recovery", root: "temporary", bytes: 2 * GiB, inodes: 50_000 },
  ] satisfies Allocation[],
  // Retained source-build logs show the two image builds can overlap. The
  // selected cluster includes the 4GiB Gateway, 6GiB agent, PostgreSQL, K3s,
  // routing/cert-manager and native-client proof. Reserve their concurrent peak.
  memoryBytes: 22 * GiB,
  protectedMemoryBytes: GiB,
  marginMemoryBytes: GiB,
  cpus: 6,
  protectedCpus: 1,
  marginCpus: 1,
  protectedBytes: 4 * GiB,
  marginBytes: 4 * GiB,
  protectedInodes: 50_000,
  marginInodes: 50_000,
  schedule: {
    setup: 600_000,
    build: 1_500_000,
    startup: 900_000,
    proof: 2_400_000,
    cleanup: 300_000,
  },
  cacheCreditBytes: 0,
} as const;

// The OpenShell first-Agent proof owns the provider control services, three pinned
// provider images, both cold source builds, two native revisions and their PVC.
// These reservations are deliberately additive to the existing cold build.
export const openShellSourceBuildPolicy = {
  ...certificateSourceBuildPolicy,
  allocations: [
    ...certificateSourceBuildPolicy.allocations,
    {
      id: "normal-native-proof-receipt",
      root: "temporary",
      bytes: 4 * 1024 * 1024,
      inodes: 64,
      setupOnly: true,
    },
    { id: "openshell-provider-images", root: "docker", bytes: 8 * GiB, inodes: 200_000 },
    {
      id: "openshell-cluster-content-and-retained-pvc",
      root: "docker",
      bytes: 12 * GiB,
      inodes: 300_000,
    },
    {
      id: "openshell-source-tools-and-archives",
      root: "temporary",
      bytes: 2 * GiB,
      inodes: 50_000,
    },
  ] satisfies Allocation[],
  memoryBytes: 28 * GiB,
  schedule: {
    setup: 600_000,
    build: 1_500_000,
    startup: 1_200_000,
    // The existing OpenShell runner owns a complete 90-minute test bound,
    // including installation startup and the required-worker redeployment.
    proof: 4_200_000,
    cleanup: 300_000,
  },
} as const;

type SourceBuildKind = "certificate" | "openshell";
const policyFor = (kind: SourceBuildKind) =>
  kind === "certificate" ? certificateSourceBuildPolicy : openShellSourceBuildPolicy;
export function isOpenShellSourceBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.CI_SELECTED_LANE === "openshell" &&
    env.CI_SELECTED_TEST_FILE === "tests/integration/local-first-agent-openshell-k3d-real.test.mjs"
  );
}
const selected = (kind: SourceBuildKind) =>
  kind === "certificate" ? isCertificateSourceBuild() : isOpenShellSourceBuild();

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const whole = (value: number, name: string) =>
  assert(Number.isSafeInteger(value) && value >= 0, `Unknown ${name}`);

// Cache usage is informational: physical free-space counters and the complete
// cold-build reservation decide admission. An ordinary du refusal may be
// recorded, but a broken command boundary or an exhausted bound remains fatal.
export async function observeSelectedBuildxCache(
  builder: string,
  command: (name: string, args: string[]) => Promise<string>,
) {
  assert(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(builder), "Invalid selected builder");
  const args = ["buildx", "du", "--builder", builder];
  const argvSha256 = sha(JSON.stringify(["docker", ...args]));
  try {
    return {
      status: "captured" as const,
      argvSha256,
      sha256: sha(await command("docker", args)),
      creditBytes: 0,
    };
  } catch (error) {
    const details = (error as { details?: Record<string, unknown> } | null)?.details;
    if (
      !(error instanceof Error) ||
      error.name !== "HeadroomCommandError" ||
      details?.operation !== "docker-buildx-du" ||
      details.argvSha256 !== argvSha256 ||
      details.reason !== "exit" ||
      !Number.isInteger(details.exitCode) ||
      (details.exitCode as number) <= 0 ||
      (details.exitCode as number) > 255 ||
      details.signal !== null ||
      details.spawnCode !== null
    ) {
      throw error;
    }
    whole(details.stdoutBytes as number, "cache observation stdout bytes");
    whole(details.stderrBytes as number, "cache observation stderr bytes");
    return {
      status: "unavailable" as const,
      argvSha256,
      reason: "command-exit" as const,
      exitCode: details.exitCode as number,
      stdoutBytes: details.stdoutBytes as number,
      stderrBytes: details.stderrBytes as number,
      creditBytes: 0,
    };
  }
}

export function isCertificateSourceBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.OCC_TEST_QA_INSTALLATION === "kubernetes" &&
    env.OCC_TEST_QA_PRESET === "Codex" &&
    env.OCC_TEST_QA_SCENARIOS === "private-gateway-certificate" &&
    env.OCC_TEST_QA_SOURCE_SHA === "working-tree"
  );
}

export function certificateSourceInputs(
  tree: string,
  nodeImage: string,
  native: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  assert(/^[a-f0-9]{40}$/.test(tree), "Unknown source tree");
  assert(/@sha256:[a-f0-9]{64}$/.test(nodeImage), "Unpinned Node build image");
  for (const name of [
    "OCC_TEST_QA_CONTROLLER_IMAGE",
    "OCC_TEST_QA_RUNTIME_IMAGE",
    "OCC_TEST_QA_REPOSITORY_IMAGE",
    "OCC_TEST_QA_REPOSITORY_INPUT_DIRECTORY",
    "OCC_CI_RUNTIME_ARTIFACT_DIRECTORY",
  ]) {
    assert(!env[name], `Regular source build conflicts with ${name}`);
  }
  const k3s = env.OCC_DEVELOPMENT_K3S_IMAGE ?? "";
  assert(!k3s || /@sha256:[a-f0-9]{64}$/.test(k3s), "Unpinned K3s input");
  return sha(JSON.stringify({ tree, nodeImage, native, k3s }));
}

export function openShellSourceInputs(
  tree: string,
  nodeImage: string,
  native: string,
  openshell: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  const common = certificateSourceInputs(tree, nodeImage, native, env);
  assert(openshell.length > 0, "Missing pinned OpenShell source inputs");
  for (const name of [
    "OCC_DEVELOPMENT_CONTROLLER_IMAGE",
    "OCC_KUBERNETES_RUNTIME_IMAGE",
    "OCC_TEST_LOCAL_FIRST_AGENT_CONTROLLER_IMAGE",
    "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
    "OCC_TEST_KUBERNETES_AGENT_IMAGE",
    "OCC_TEST_OPENSHELL_GATEWAY_IMAGE",
    "OCC_TEST_OPENSHELL_SANDBOX_IMAGE",
    "OCC_TEST_OPENSHELL_SUPERVISOR_IMAGE",
  ]) {
    assert(!env[name], `Working-tree OpenShell build conflicts with ${name}`);
  }
  return sha(
    JSON.stringify({
      common,
      openshell,
      source: "working-tree",
    }),
  );
}

async function sourceBuildInputs(
  kind: SourceBuildKind,
  tree: string,
  nodeImage: string,
  native: string,
) {
  return kind === "certificate"
    ? certificateSourceInputs(tree, nodeImage, native)
    : openShellSourceInputs(
        tree,
        nodeImage,
        native,
        await readFile("scripts/ci/openshell.ts", "utf8"),
      );
}

export function evaluateCertificateSourceBuild(
  phase: ResourcePhase,
  actual: HostedResourceSnapshot,
  expected: Pick<HostedResourceSnapshot, "source" | "tree" | "inputs" | "server">,
  policy:
    | typeof certificateSourceBuildPolicy
    | typeof openShellSourceBuildPolicy = certificateSourceBuildPolicy,
) {
  for (const key of ["source", "tree", "inputs", "server"] as const) {
    assert(actual[key] && actual[key] === expected[key], `Changed hosted ${key}`);
  }
  assert(/^[a-f0-9]{40}$/.test(actual.source) && /^[a-f0-9]{40}$/.test(actual.tree));
  assert(/^[a-f0-9]{64}$/.test(actual.inputs) && actual.builder);
  const groups = new Map<
    string,
    {
      availableBytes: number;
      availableInodes: number;
      bytes: number;
      inodes: number;
      allocations: string[];
    }
  >();
  const ids = new Set<string>();
  for (const term of policy.allocations) {
    assert(!ids.has(term.id), "Duplicate resource allocation");
    ids.add(term.id);
    const fs = actual.roots[term.root];
    assert(fs?.id, `Missing filesystem for ${term.root}`);
    whole(fs.availableBytes, "filesystem bytes");
    whole(fs.availableInodes, "filesystem inodes");
    whole(fs.capacityBytes, "filesystem capacity");
    whole(fs.capacityInodes, "filesystem inode capacity");
    assert(
      fs.availableBytes <= fs.capacityBytes && fs.availableInodes <= fs.capacityInodes,
      "Invalid filesystem free counters",
    );
    const group = groups.get(fs.id) ?? { ...fs, bytes: 0, inodes: 0, allocations: [] };
    group.availableBytes = Math.min(group.availableBytes, fs.availableBytes);
    group.availableInodes = Math.min(group.availableInodes, fs.availableInodes);
    if (phase === "before-setup" || !("setupOnly" in term && term.setupOnly)) {
      group.bytes += term.bytes;
      group.inodes += term.inodes;
      group.allocations.push(term.id);
    }
    groups.set(fs.id, group);
  }
  const filesystems = [...groups].map(([id, group]) => {
    const requiredBytes = group.bytes + policy.protectedBytes + policy.marginBytes;
    const requiredInodes = group.inodes + policy.protectedInodes + policy.marginInodes;
    assert(
      group.availableBytes >= requiredBytes,
      `Insufficient bytes on ${id}: ${group.availableBytes} < ${requiredBytes}`,
    );
    assert(
      group.availableInodes >= requiredInodes,
      `Insufficient inodes on ${id}: ${group.availableInodes} < ${requiredInodes}`,
    );
    return { id, ...group, requiredBytes, requiredInodes };
  });
  for (const key of ["memoryAvailable", "cpusAvailable", "remainingMs"] as const) {
    whole(actual[key], key);
  }
  const schedule = policy.schedule;
  const requiredMs =
    schedule.build +
    schedule.startup +
    schedule.proof +
    schedule.cleanup +
    (phase === "before-setup" ? schedule.setup : 0);
  assert(
    actual.memoryAvailable >=
      policy.memoryBytes + policy.protectedMemoryBytes + policy.marginMemoryBytes,
    "Insufficient effective memory",
  );
  assert(
    actual.cpusAvailable >= policy.cpus + policy.protectedCpus + policy.marginCpus,
    "Insufficient effective CPUs",
  );
  assert(actual.remainingMs >= requiredMs, "Insufficient complete source-build time");
  return { phase, filesystems, requiredMs, policy, actual };
}

function countCpus(value: string): number {
  const cpus = new Set<number>();
  if (value.trim() === "") {
    return 0;
  }
  for (const part of value.trim().split(",")) {
    assert(/^\d+(?:-\d+)?$/.test(part), "Unknown cpuset");
    const [start, end = start] = part.split("-").map(Number);
    assert(start !== undefined && end !== undefined && end >= start && end < 1_000_000);
    for (let cpu = start; cpu <= end; cpu++) {
      cpus.add(cpu);
    }
  }
  return cpus.size;
}

const cgroupRoot = "/sys/fs/cgroup";
const requiredControllers = ["memory", "cpu", "cpuset"] as const;
type ReadResourceText = (path: string) => Promise<string>;

function resourceInteger(value: string, name: string): number {
  assert(/^\d+$/.test(value), `Malformed ${name}`);
  const result = Number(value);
  whole(result, name);
  return result;
}

function controllers(value: string): Set<string> {
  const names = value.trim() === "" ? [] : value.trim().split(/\s+/);
  assert(
    names.every((name) => /^[a-z][a-z0-9_]*$/.test(name)),
    "Malformed cgroup controllers",
  );
  assert(new Set(names).size === names.length, "Duplicate cgroup controller");
  return new Set(names);
}

// The root has no memory.max/current or cpu.max. A namespaced subtree can
// present itself as '/', so require the actual root interfaces before treating
// those absent files as unlimited. Walk every visible ancestor for quotas;
// controller enablement proves when a descendant has no local controller file.
export async function observeEffectiveResources(
  readText: ReadResourceText = (path) => readFile(path, "utf8"),
  parallelism: () => number = availableParallelism,
  includePids = false,
) {
  const required = includePids ? [...requiredControllers, "pids"] : requiredControllers;
  let pidsAvailable = Number.MAX_SAFE_INTEGER;
  let swapAvailable = Number.MAX_SAFE_INTEGER;
  const meminfo = await readText("/proc/meminfo");
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo)?.[1];
  assert(available, "Missing MemAvailable");
  let memoryAvailable = resourceInteger(available, "MemAvailable") * 1024;
  whole(memoryAvailable, "MemAvailable bytes");
  let cpusAvailable = parallelism();
  whole(cpusAvailable, "available parallelism");
  assert(cpusAvailable > 0, "No available CPUs");
  const membershipText = await readText("/proc/self/cgroup");
  const memberships = membershipText.trim().split("\n");
  assert(memberships.length === 1 && memberships[0]?.startsWith("0::/"), "Unified cgroup required");
  const membership = memberships[0]!.slice(3);
  assert(
    resolve(membership) === membership &&
      !membership.includes("\\") &&
      [...membership].every(
        (character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
      ),
    "Noncanonical cgroup membership",
  );
  const mountinfo = await readText("/proc/self/mountinfo");
  const mounts = mountinfo.split("\n").filter((line) => line.includes(" - cgroup2 "));
  const mount = mounts[0]?.split(" ");
  assert(
    mounts.length === 1 && mount?.[3] === "/" && mount[4] === cgroupRoot,
    "Unknown cgroup mount",
  );
  const leaf = resolve(cgroupRoot, `.${membership}`);
  assert(leaf === cgroupRoot || leaf.startsWith(`${cgroupRoot}/`), "Escaped cgroup root");
  const paths = [leaf];
  while (paths[0] !== cgroupRoot) {
    paths.unshift(dirname(paths[0]!));
  }
  const observed = new Map<string, string>();
  const stable = async (path: string) => {
    const value = (await readText(path)).trim();
    observed.set(path, value);
    return value;
  };
  const optional = async (path: string) => {
    try {
      return (await readText(path)).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  };
  let inherited = new Set<string>();
  let effectiveCpuset = cpusAvailable;
  for (const current of paths) {
    const root = current === cgroupRoot;
    const availableControllers = controllers(await stable(join(current, "cgroup.controllers")));
    const enabled = controllers(await stable(join(current, "cgroup.subtree_control")));
    assert(
      [...enabled].every((name) => availableControllers.has(name)),
      "Unavailable subtree controller",
    );
    if (root) {
      assert(
        required.every((name) => availableControllers.has(name)),
        "Required unified controllers unavailable",
      );
    } else {
      assert((await stable(join(current, "cgroup.type"))) === "domain", "Unsupported cgroup type");
      assert(
        required.every((name) => availableControllers.has(name) === inherited.has(name)),
        "Changed cgroup controller ancestry",
      );
    }
    const has = (name: string) => root || inherited.has(name);
    const field = async (name: string, required: boolean) => {
      const value = await optional(join(current, name));
      assert(
        required ? value !== undefined : value === undefined,
        `Unexpected ${name} interface at ${current}`,
      );
      return value;
    };
    const memoryMax = await field("memory.max", !root && has("memory"));
    const memoryCurrent = await field("memory.current", !root && has("memory"));
    if (memoryMax !== undefined && memoryCurrent !== undefined) {
      const used = resourceInteger(memoryCurrent, "cgroup memory.current");
      if (memoryMax !== "max") {
        const limit = resourceInteger(memoryMax, "cgroup memory.max");
        memoryAvailable = Math.min(memoryAvailable, Math.max(0, limit - used));
      }
    }
    if (includePids && !root && has("memory")) {
      const maximum = await field("memory.swap.max", true);
      const used = resourceInteger(
        (await field("memory.swap.current", true))!,
        "memory.swap.current",
      );
      if (maximum !== "max") {
        swapAvailable = Math.min(
          swapAvailable,
          Math.max(0, resourceInteger(maximum!, "memory.swap.max") - used),
        );
      }
    }
    const cpuMax = await field("cpu.max", !root && has("cpu"));
    if (includePids && !root && has("pids")) {
      const maximum = await field("pids.max", true);
      const currentPids = resourceInteger((await field("pids.current", true))!, "pids.current");
      if (maximum !== "max") {
        pidsAvailable = Math.min(
          pidsAvailable,
          Math.max(0, resourceInteger(maximum!, "pids.max") - currentPids),
        );
      }
    }
    if (cpuMax !== undefined) {
      const match = /^(max|\d+) (\d+)$/.exec(cpuMax);
      assert(match, "Malformed cpu.max");
      const period = resourceInteger(match[2]!, "CPU period");
      assert(period > 0, "Invalid CPU period");
      if (match[1] !== "max") {
        const quota = resourceInteger(match[1]!, "CPU quota");
        assert(quota > 0, "Invalid CPU quota");
        cpusAvailable = Math.min(cpusAvailable, Math.floor(quota / period));
      }
    }
    const cpuset = await field("cpuset.cpus.effective", has("cpuset"));
    if (cpuset !== undefined) {
      // A partition parent can give CPUs to its child and have an empty own
      // effective set. The nearest enabled set describes this task's CPUs.
      effectiveCpuset = countCpus(cpuset);
    }
    inherited = enabled;
  }
  assert(effectiveCpuset > 0, "Empty live cpuset");
  assert((await readText("/proc/self/cgroup")) === membershipText, "Changed cgroup membership");
  assert((await readText("/proc/self/mountinfo")) === mountinfo, "Changed cgroup mount");
  for (const [path, value] of observed) {
    assert((await readText(path)).trim() === value, "Changed cgroup controller state");
  }
  return {
    memoryAvailable,
    cpusAvailable: Math.min(cpusAvailable, effectiveCpuset),
    ...(includePids && { pidsAvailable, swapAvailable }),
  };
}

async function filesystem(
  path: string,
  command: (name: string, args: string[]) => Promise<string>,
): Promise<Filesystem> {
  assert(isAbsolute(path) && resolve(path) === path, "Noncanonical resource path");
  let existing = path;
  try {
    for (;;) {
      try {
        await stat(existing);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || existing === "/") {
          throw error;
        }
        existing = dirname(existing);
      }
    }
    assert((await realpath(existing)) === existing, "Aliased resource root");
    const [s, fs] = await Promise.all([stat(existing), statfs(existing)]);
    assert(s.isDirectory());
    return {
      id: String(s.dev),
      availableBytes: fs.bavail * fs.bsize,
      availableInodes: fs.ffree,
      capacityBytes: fs.blocks * fs.bsize,
      capacityInodes: fs.files,
    };
  } catch (error) {
    if (!["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw error;
    }
    // Docker's volume directory can be root-only. The existing hosted runner's
    // sudo boundary is used solely for these literal readlink/stat operations.
    const canonical = await command("/usr/bin/sudo", [
      "-n",
      "--",
      "/usr/bin/readlink",
      "-e",
      "--",
      existing,
    ]);
    assert(canonical.trim() === existing, "Aliased protected resource root");
    const identity = await command("/usr/bin/sudo", [
      "-n",
      "--",
      "/usr/bin/stat",
      "--format=%F:%d",
      "--",
      existing,
    ]);
    const match = /^directory:(\d+)$/.exec(identity.trim());
    assert(match, "Protected resource is not a directory");
    const counters = (
      await command("/usr/bin/sudo", [
        "-n",
        "--",
        "/usr/bin/stat",
        "--file-system",
        "--format=%a:%S:%d:%b:%c",
        "--",
        existing,
      ])
    )
      .trim()
      .split(":")
      .map(Number);
    assert(counters.length === 5);
    return {
      id: match[1]!,
      availableBytes: counters[0]! * counters[1]!,
      availableInodes: counters[2]!,
      capacityBytes: counters[3]! * counters[1]!,
      capacityInodes: counters[4]!,
    };
  }
}

export async function consumeCertificateSourceBuildSetup(
  execute: Execute,
  kind: SourceBuildKind = "certificate",
) {
  assert(selected(kind));
  const policy = policyFor(kind);
  const directory = join(process.env.RUNNER_TEMP!, "qa-source-resources");
  const prior = JSON.parse(await readFile(join(directory, "before-setup.json"), "utf8"));
  const started = performance.now();
  let observationBytes = prior.observationBytes as number;
  whole(observationBytes, "prior observation bytes");
  whole(prior.observationMs, "prior observation duration");
  const command: Execute = (name, args) => {
    const remaining = 90_000 - prior.observationMs - (performance.now() - started);
    assert(remaining > 0, "Hosted observation deadline");
    return execute(name, args, Math.min(10_000, remaining), (bytes) => {
      observationBytes += bytes;
      assert(observationBytes <= 2 * 1024 * 1024, "Hosted observation output bound");
    });
  };
  assert(
    prior.run === process.env.GITHUB_RUN_ID &&
      prior.attempt === process.env.GITHUB_RUN_ATTEMPT &&
      prior.job === process.env.GITHUB_JOB &&
      prior.runner === process.env.RUNNER_NAME,
  );
  assert(prior.status === "passed" && prior.policyHash === sha(JSON.stringify(policy)));
  assert(prior.deadline === Number(process.env.CI_RUNNER_DEADLINE_MS));
  const source = (await command("git", ["-C", process.cwd(), "rev-parse", "HEAD"], 10_000)).trim();
  const tree = (
    await command("git", ["-C", process.cwd(), "rev-parse", "HEAD^{tree}"], 10_000)
  ).trim();
  await command("git", ["-C", process.cwd(), "diff", "--exit-code", "HEAD", "--"], 10_000);
  const nodeImage =
    effectiveLaneEnv(kind === "certificate" ? "qa-matrix" : "openshell").NODE_BASE_IMAGE ?? "";
  const native = await readFile("deploy/runtime/openclaw-source.json", "utf8");
  const inputs = await sourceBuildInputs(kind, tree, nodeImage, native);
  assert(
    source === process.env.GITHUB_SHA && process.env.npm_config_store_dir === prior.paths.store,
  );
  const roots = {} as Record<Root, Filesystem>;
  for (const [name, path] of Object.entries(prior.paths as Record<Root, string>)) {
    roots[name as Root] = await filesystem(path, (commandName, args) =>
      command(commandName, args, 10_000),
    );
  }
  const resources = await observeEffectiveResources();
  resources.memoryAvailable = Math.min(resources.memoryAvailable, prior.serverCapacity.memoryBytes);
  resources.cpusAvailable = Math.min(resources.cpusAvailable, prior.serverCapacity.cpus);
  const result = evaluateCertificateSourceBuild(
    "before-setup",
    {
      ...prior.result.actual,
      source,
      tree,
      inputs,
      roots,
      ...resources,
      remainingMs: Math.max(0, prior.deadline - Date.now()),
    },
    prior.result.actual,
    policy,
  );
  const observationMs = Math.ceil(prior.observationMs + performance.now() - started);
  assert(observationMs <= 90_000, "Hosted observation deadline");
  await writeFile(
    join(directory, "before-growth.json"),
    `${JSON.stringify({ ...prior, observationMs, observationBytes, result })}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

export async function guardCertificateSourceBuild(
  phase: ResourcePhase,
  execute: Execute,
  kind: SourceBuildKind = "certificate",
) {
  assert(selected(kind), "Wrong hosted source-build selection");
  const policy = policyFor(kind);
  assert(
    process.platform === "linux" &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.RUNNER_OS === "Linux",
  );
  assert(
    /^\d+$/.test(process.env.GITHUB_RUN_ID ?? "") &&
      /^\d+$/.test(process.env.GITHUB_RUN_ATTEMPT ?? ""),
  );
  assert(process.env.RUNNER_NAME && process.env.GITHUB_JOB);
  assert(
    !process.env.DOCKER_CONTEXT &&
      (!process.env.DOCKER_HOST || process.env.DOCKER_HOST === "unix:///var/run/docker.sock"),
    "Hosted Docker must be local",
  );
  assert(
    process.arch === "x64" && process.versions.node === "24.22.1",
    "Unexpected hosted Node runtime",
  );
  const osRelease = await readFile("/etc/os-release", "utf8");
  assert(
    /^ID=ubuntu$/m.test(osRelease) && /^VERSION_ID="24\.04"$/m.test(osRelease),
    "Expected Ubuntu 24.04",
  );
  const workspace = await realpath(process.cwd());
  const temporary = process.env.RUNNER_TEMP!;
  const tools = process.env.RUNNER_TOOL_CACHE!;
  assert(
    temporary &&
      tools &&
      process.env.npm_config_store_dir === join(temporary, "qa-source-pnpm-store"),
  );
  const previous =
    phase === "before-build"
      ? JSON.parse(
          await readFile(join(temporary, "qa-source-resources", "before-growth.json"), "utf8"),
        )
      : undefined;
  const spentMs = previous?.observationMs ?? 0;
  whole(spentMs, "prior observation duration");
  const started = performance.now();
  let rawBytes: number = previous?.observationBytes ?? 0;
  whole(rawBytes, "prior observation bytes");
  const command = async (name: string, args: string[]) => {
    assert(spentMs + performance.now() - started < 90_000, "Hosted observation deadline");
    const body = await execute(
      name,
      args,
      Math.min(10_000, Math.max(1, 90_000 - spentMs - (performance.now() - started))),
      (bytes) => {
        rawBytes += bytes;
        assert(rawBytes <= 2 * 1024 * 1024, "Hosted observation output bound");
      },
    );
    return body.trim();
  };
  const source = await command("git", ["-C", workspace, "rev-parse", "HEAD"]);
  assert(source === process.env.GITHUB_SHA, "Source is not the executing GitHub SHA");
  const [tree, parents] = (
    await command("git", ["-C", workspace, "show", "-s", "--format=%T%n%P", "HEAD"])
  ).split("\n");
  assert(tree);
  await command("git", ["-C", workspace, "diff", "--exit-code", "HEAD", "--"]);
  const nodeImage =
    effectiveLaneEnv(kind === "certificate" ? "qa-matrix" : "openshell").NODE_BASE_IMAGE ?? "";
  assert(/@sha256:[a-f0-9]{64}$/.test(nodeImage), "Unpinned Node build image");
  const native = await readFile(join(workspace, "deploy/runtime/openclaw-source.json"), "utf8");
  const inputs = await sourceBuildInputs(kind, tree, nodeImage, native);
  const info = JSON.parse(await command("docker", ["info", "--format", "{{json .}}"]));
  const version = JSON.parse(await command("docker", ["version", "--format", "{{json .Server}}"]));
  assert(
    info.ID &&
      info.DockerRootDir &&
      info.OSType === "linux" &&
      info.Architecture === "x86_64" &&
      version.Version,
  );
  assert(
    info.Name === hostname() && info.KernelVersion === release(),
    "Docker server is not this runner",
  );
  assert(info.Driver === "overlay2" || info.Driver === "overlayfs", "Unsupported image store");
  const server = sha(
    JSON.stringify([info.ID, info.Name, info.DockerRootDir, info.Driver, version.Version]),
  );
  const inventoryHash = sha(await command("docker", ["system", "df", "--verbose"]));
  const buildersHash = sha(await command("docker", ["buildx", "ls", "--format", "json"]));
  const builder = phase === "before-setup" ? "default" : (process.env.BUILDX_BUILDER ?? "");
  assert(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(builder));
  const inspected = await command("docker", ["buildx", "inspect", builder]);
  assert(
    new RegExp(`^Name:\\s+${builder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m").test(
      inspected,
    ),
  );
  assert(
    /^\s*Endpoint:\s+(?:default|unix:\/\/\/var\/run\/docker.sock)\s*$/m.test(inspected),
    "Remote builder is unsupported",
  );
  const cacheInventory = await observeSelectedBuildxCache(builder, command);
  let buildkit = info.DockerRootDir as string;
  let builderIdentity: Record<string, string> = {
    name: builder,
    inspectSha256: sha(inspected),
    driver: "docker",
  };
  if (phase === "before-build") {
    assert(
      /^Driver:\s+docker-container\s*$/m.test(inspected),
      "Expected selected container builder",
    );
    const node = /^Nodes:\s*\nName:\s+([A-Za-z0-9_.-]+)\s*$/m.exec(inspected)?.[1];
    assert(node && /^Status:\s+running\s*$/m.test(inspected), "Builder is not running");
    const container = JSON.parse(
      await command("docker", [
        "inspect",
        "--type",
        "container",
        "--format",
        '{"Id":{{json .Id}},"Running":{{json .State.Running}},"Mounts":{{json .Mounts}}}',
        `buildx_buildkit_${node}`,
      ]),
    );
    assert(/^[a-f0-9]{64}$/.test(container.Id) && container.Running === true);
    const mounts = container.Mounts.filter(
      (item: { Destination: string }) => item.Destination === "/var/lib/buildkit",
    );
    assert(
      mounts.length === 1 &&
        mounts[0].Type === "volume" &&
        mounts[0].Driver === "local" &&
        mounts[0].RW === true,
    );
    buildkit = mounts[0].Source;
    builderIdentity = {
      ...builderIdentity,
      driver: "docker-container",
      node,
      containerId: container.Id,
      state: buildkit,
    };
    assert(
      !relative(info.DockerRootDir, buildkit).startsWith(".."),
      "Builder state is outside the local image store",
    );
  } else {
    assert(/^Driver:\s+docker\s*$/m.test(inspected), "Expected existing local default builder");
  }
  const home = process.env.HOME;
  assert(home && isAbsolute(home));
  const cache = process.env.XDG_CACHE_HOME || join(home, ".cache");
  const goPath = process.env.GOPATH || join(home, "go");
  assert(!goPath.includes(":"), "Multiple Go workspaces are unsupported");
  const paths: Record<Root, string> = {
    goModules: process.env.GOMODCACHE || join(goPath, "pkg/mod"),
    goBuild: process.env.GOCACHE || join(cache, "go-build"),
    corepack: process.env.COREPACK_HOME || join(cache, "node/corepack"),
    packageManager: process.env.PNPM_HOME || dirname(process.execPath),
    browser: process.env.PLAYWRIGHT_BROWSERS_PATH || join(cache, "ms-playwright"),
    systemPackages: "/usr",
    packageDatabase: "/var/lib/dpkg",
    aptCache: "/var/cache/apt",
    systemTemporary: "/tmp",
    workspace,
    temporary,
    tools,
    store: process.env.npm_config_store_dir,
    docker: info.DockerRootDir,
    buildkit,
  };
  const roots = {} as Record<Root, Filesystem>;
  for (const [name, path] of Object.entries(paths)) {
    roots[name as Root] = await filesystem(path, command);
  }
  const resources = await observeEffectiveResources();
  whole(info.MemTotal, "Docker memory");
  whole(info.NCPU, "Docker CPUs");
  resources.memoryAvailable = Math.min(resources.memoryAvailable, info.MemTotal);
  resources.cpusAvailable = Math.min(resources.cpusAvailable, info.NCPU);
  const deadline = Number(process.env.CI_RUNNER_DEADLINE_MS);
  whole(deadline, "lane deadline");
  const actual = {
    source,
    tree,
    inputs,
    server,
    builder,
    roots,
    ...resources,
    remainingMs: Math.max(0, deadline - Date.now()),
  };
  const directory = join(temporary, "qa-source-resources");
  const policyHash = sha(JSON.stringify(policy));
  let expected = actual;
  if (phase === "before-build") {
    const schedule = policy.schedule;
    assert(
      Number(process.env.OPENCLAW_CI_IMAGE_BUILD_TEST_RESERVE_MS) ===
        schedule.startup + schedule.proof + schedule.cleanup,
      "Image build does not reserve the complete selected proof",
    );
    const prior = previous;
    assert(
      prior.status === "passed" &&
        prior.run === process.env.GITHUB_RUN_ID &&
        prior.attempt === process.env.GITHUB_RUN_ATTEMPT &&
        prior.job === process.env.GITHUB_JOB &&
        prior.runner === process.env.RUNNER_NAME &&
        prior.policyHash === policyHash,
    );
    expected = prior.result.actual;
  }
  const result = evaluateCertificateSourceBuild(phase, actual, expected, policy);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const receipt = {
    kind: `${kind}-source-build-resources`,
    status: "passed",
    serverCapacity: { memoryBytes: info.MemTotal, cpus: info.NCPU },
    serverIdentity: {
      id: info.ID,
      name: info.Name,
      root: info.DockerRootDir,
      driver: info.Driver,
      version: version.Version,
      kernel: info.KernelVersion,
    },
    runnerImage: {
      osReleaseSha256: sha(osRelease),
      version: process.env.ImageVersion ?? null,
      node: process.versions.node,
    },
    builderIdentity,
    run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    job: process.env.GITHUB_JOB,
    runner: process.env.RUNNER_NAME,
    parents,
    policyHash,
    deadline,
    inventoryHash,
    buildersHash,
    cacheHash: cacheInventory.status === "captured" ? cacheInventory.sha256 : null,
    cacheInventory,
    observationBytes: rawBytes,
    observationMs: Math.ceil(spentMs + performance.now() - started),
    paths,
    result,
  };
  assert(receipt.observationMs <= 90_000, "Hosted observation deadline");
  await writeFile(join(directory, `${phase}.json`), `${JSON.stringify(receipt)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}
