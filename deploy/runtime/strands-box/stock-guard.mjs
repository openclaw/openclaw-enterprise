import { spawn } from "node:child_process";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";

// Wait for close even on cancellation so the probe has been reaped before
// PID 1 exits. Drop its stdout too if an inherited descriptor stays open.
export async function requireStockVersion(executable, env, signal, timeout = 5000) {
  signal.throwIfAborted();
  const probe = spawn(executable, ["--version"], { env, stdio: ["ignore", "pipe", "ignore"] });
  let version = "";
  let failed = false;
  const stop = () => {
    failed = true;
    probe.stdout.destroy();
    probe.kill("SIGKILL");
  };
  const timer = setTimeout(stop, timeout);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const code = await new Promise((resolve) => {
      probe.on("error", () => {
        failed = true;
      });
      probe.stdout.on("error", stop);
      probe.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (version.length + chunk.length > 1024) {
          stop();
          return;
        }
        version += chunk;
      });
      probe.once("close", resolve);
    });
    signal.throwIfAborted();
    if (failed || code !== 0 || version.trim() !== "strands-box 0.3.3") {
      throw new Error("Stock Strands Box version check failed");
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

// Check the running task on both sides of Box's namespace setup. A Pod
// declaration alone cannot detect a profile loaded in complain mode.
export function requireStockProfile() {
  const label = readFileSync("/proc/self/attr/current", "utf8").replace(/\0$/u, "").trim();
  const status = readFileSync("/proc/self/status", "utf8");
  if (
    label !== "oce-strands-box-v0.3.1 (enforce)" ||
    !/^NoNewPrivs:\s+1$/mu.test(status) ||
    !/^Seccomp:\s+2$/mu.test(status) ||
    !/^CapEff:\s+0+$/mu.test(status)
  ) {
    throw new Error("Stock Strands Box confinement is unavailable");
  }
}

// Container masks would prevent Box from mounting private procfs. Reapply
// them with Box deny mounts. Optional entries vary by node and kernel.
function procEntries() {
  const directories = ["asound", "acpi", "scsi"];
  const files = [
    "interrupts",
    "kcore",
    "keys",
    "latency_stats",
    "timer_list",
    "timer_stats",
    "sched_debug",
  ];
  const entries = [];
  for (const name of [...directories, ...files]) {
    const path = `/proc/${name}`;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!(directories.includes(name) ? stat.isDirectory() : stat.isFile())) {
      throw new Error("Unexpected stock Strands Box procfs entry");
    }
    entries.push({ path, stat });
  }
  return entries;
}

export function prepareStockConfig(config = readFileSync("/etc/strands-box/box.toml", "utf8")) {
  const sections = config.split("\n[agent.filesystem]\n");
  if (sections.length !== 2) throw new Error("Invalid stock Strands Box configuration");
  const paths = procEntries().map(({ path }) => path);
  const output = "/run/strands-box/stock.toml";
  // This mount is private to the launcher. Never reuse an earlier launch's file.
  writeFileSync(output, sections.join(`\n[agent.filesystem]\ndeny = ${JSON.stringify(paths)}\n`), {
    flag: "wx",
    mode: 0o400,
  });
  return output;
}

export function requireStockMasks() {
  const proc = lstatSync("/proc");
  if (
    !proc.isDirectory() ||
    procEntries().some(({ stat }) => stat.dev === proc.dev || (stat.isFile() && stat.size !== 0)) ||
    lstatSync("/sys/firmware", { throwIfNoEntry: false }) ||
    lstatSync("/sys/devices/virtual/powercap", { throwIfNoEntry: false })
  ) {
    throw new Error("Missing stock Strands Box kernel path masks");
  }
}

// The Git global config inner.mjs writes. With the repository phantom, the
// Basic header goes only to the selected repositories, or to all of
// github.com when the manifest names none (revisions without public reads).
export function stockGitConfig(phantom, repositories) {
  const lines = [
    "[credential]",
    "\thelper =",
    "[http]",
    "\tsslVerify = true",
    "\tfollowRedirects = false",
  ];
  if (phantom !== undefined) {
    const basicAuth = Buffer.from(`x-access-token:${phantom}`).toString("base64");
    const scopes =
      Array.isArray(repositories) && repositories.length > 0
        ? repositories.map((repo) => {
            if (
              typeof repo !== "string" ||
              !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9._-]{0,99}$/u.test(repo)
            ) {
              throw new Error("Invalid Strands Box managed Git repository");
            }
            return `https://github.com/${repo}.git`;
          })
        : ["https://github.com/"];
    for (const scope of scopes) {
      lines.push(`[http "${scope}"]`, `\textraHeader = Authorization: Basic ${basicAuth}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}
