import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { startStockCredsd } from "./stock-credsd.mjs";
import { holdStockCredentials, requireModelKey } from "./stock-stage.mjs";
import { prepareStockConfig, requireStockProfile, requireStockVersion } from "./stock-guard.mjs";
import { connectStockControl, pipeStockBox } from "./stock-launch-transport.mjs";

const executable = "/opt/strands-box/strands-box";
// Container PID 1 drops SIGTERM/SIGINT until handlers are installed. Register
// them before startup checks and control socket polling so termination during
// startup exits cleanly instead of hanging until SIGKILL.
const shutdown = new AbortController();
let stopBox;
let credsd;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    shutdown.abort();
    stopBox?.();
    credsd?.close();
  });
}
async function main() {
  // Container PID 1 exiting also retires descendants if Box loses supervision.
  if (process.pid !== 1) {
    throw new Error();
  }
  requireStockProfile();
  const manifest = JSON.parse(readFileSync("/etc/strands-box/workload.json", "utf8"));
  const supplied = process.env.OCE_STRANDS_OPENAI_KEY;
  delete process.env.OCE_STRANDS_OPENAI_KEY;
  const podUid = process.env.OCE_STRANDS_POD_UID;
  const staged = manifest.stockStaged !== undefined;
  if (
    manifest.stockTransport !== true ||
    (staged ? supplied !== undefined || !podUid : podUid !== undefined)
  ) {
    throw new Error();
  }
  const credentialEnv = staged ? {} : { OPENAI_API_KEY: requireModelKey(supplied) };
  const env = { HOME: "/home/node", PATH: process.env.PATH, EXPERIMENTAL_LINUX_SUPPORT: "TRUE" };
  await requireStockVersion(executable, env, shutdown.signal);
  const input = readFileSync("/etc/strands-box/box.toml");
  let account;
  const control = await connectStockControl(undefined, undefined, shutdown.signal);
  if (shutdown.signal.aborted) {
    control.destroy();
    return;
  }
  // Only Box run receives the real values (or credsd socket). Its egress routes
  // substitute placeholders in the nested namespace. Never forward raw Box diagnostics.
  try {
    if (staged) {
      stopBox = () => control.destroy();
      const held = await holdStockCredentials(
        control,
        manifest.stockStaged,
        podUid,
        input,
        readFileSync("/etc/strands-box/policy.dw"),
        undefined,
        undefined,
        shutdown.signal,
      );
      if (shutdown.signal.aborted) {
        return;
      }
      account = held.account;
      const credsdEntries = held.credsd;
      const hasRotating = credsdEntries.some((entry) => entry.rotating);
      credsd = await startStockCredsd({
        credentials: credsdEntries,
        ...(hasRotating ? {} : { refreshPath: "" }),
      });
    }
    const config = prepareStockConfig(input.toString(), account);
    const box = spawn(executable, ["run", "--config", config], {
      env: {
        ...env,
        ...credentialEnv,
        ...(credsd ? { CREDSD_SOCKET: credsd.socketPath } : {}),
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const { stop, done } = pipeStockBox(control, box);
    stopBox = stop;
    process.exitCode = await done;
    if (process.exitCode) {
      console.error("Stock Strands Box supervision ended.");
    }
  } finally {
    credsd?.close();
    control.destroy();
  }
}

try {
  await main();
} catch {
  if (!shutdown.signal.aborted) {
    console.error("Stock Strands Box launcher failed to start.");
    process.exitCode = 1;
  }
}
