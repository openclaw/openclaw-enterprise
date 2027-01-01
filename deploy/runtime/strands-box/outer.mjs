import { readFileSync, unlinkSync } from "node:fs";
import { spawn } from "node:child_process";
import { agentMetadata } from "./agent-metadata.mjs";
import { nativeStatus } from "./status.mjs";
import { readWorkspaceOutcome, serveHarness } from "./supervisor.mjs";

// Register termination handlers before startup waits so SIGTERM/SIGINT exits
// cleanly during receipt polling or control accept instead of hanging until SIGKILL.
const shutdown = new AbortController();
let stop;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    shutdown.abort();
    stop?.();
  });
}

const manifest = JSON.parse(readFileSync(process.argv[2], "utf8"));
// The private socket belongs to the file-node init container. Kubernetes starts
// this supervisor once the node can report either terminal baseline outcome.
const startupFailure = manifest.workspaceOutcome
  ? await readWorkspaceOutcome(manifest.workspaceOutcome)
  : undefined;
const directory = "/run/strands-listener";
const probePath = directory + "/probe.sock";
const tls = {
  key: readFileSync(directory + "/key.pem"),
  cert: readFileSync(directory + "/peer.pem"),
};
// A restarted supervisor cannot inherit the admitted execution's TLS identity.
unlinkSync(directory + "/key.pem");
if (manifest.stockStaged !== undefined && manifest.stockTransport !== true) {
  throw new Error("Missing stock Strands Box transport");
}
if (manifest.stockTransport === true && manifest.gateway !== undefined) {
  throw new Error("Unexpected stock Strands Box Gateway route");
}
let stockControl;
if (!startupFailure && manifest.stockTransport === true && !shutdown.signal.aborted) {
  try {
    const { acceptStockControl } = await import("./stock-launch-transport.mjs");
    stockControl = await acceptStockControl(tls.cert, { signal: shutdown.signal });
  } catch (error) {
    if (!shutdown.signal.aborted) {
      throw error;
    }
  }
}
if (shutdown.signal.aborted) {
  stockControl?.destroy();
  process.exitCode = 0;
} else {
  const box =
    startupFailure || stockControl
      ? undefined
      : spawn("/opt/strands-box/strands-box", ["run", "--config", "/etc/strands-box/box.toml"], {
          stdio: ["pipe", "pipe", "inherit"],
          env: { HOME: "/home/node", PATH: process.env.PATH, EXPERIMENTAL_LINUX_SUPPORT: "TRUE" },
        });
  const closeMetadata =
    stockControl && manifest.agentMetadata
      ? agentMetadata(manifest.agentMetadata, tls.cert)
      : undefined;
  ({ stop } = serveHarness(manifest, {
    tls,
    probePath,
    reader: stockControl ?? box?.stdout,
    writer: stockControl ?? box?.stdin,
    status: () => nativeStatus(probePath, startupFailure),
    terminate() {
      closeMetadata?.();
      if (stockControl) {
        stockControl.destroy();
        process.exitCode = shutdown.signal.aborted ? 0 : 1;
      }
      box?.kill("SIGTERM");
      if (box) {
        setTimeout(() => box.kill("SIGKILL"), 8000).unref();
      }
    },
  }));
  box?.once("error", () => {
    console.error("Strands Box child process failed.");
    process.exitCode = 1;
    stop();
  });
  box?.once("exit", (code) => {
    stop();
    process.exitCode = shutdown.signal.aborted || code === 0 ? 0 : 1;
  });
}
