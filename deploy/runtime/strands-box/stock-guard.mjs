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

export function prepareStockConfig(
  config = readFileSync("/etc/strands-box/box.toml", "utf8"),
  account,
) {
  if (account !== undefined) {
    // Only the trusted release supplies account metadata. Box supplies the access placeholder.
    const field = "OCE_CODEX_CHATGPT_ACCOUNT = " + JSON.stringify(JSON.stringify(account)) + "\n";
    const table = "\n[agent.env]\n";
    config = config.includes(table)
      ? config.replace(table, () => table + field)
      : config + table + field;
  }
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
