import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

const STOCK_CONTROL_SOCKET = "/run/strands-stock/control.sock";
const START_TIMEOUT_MS = 60_000;
const RECEIPT_TIMEOUT_MS = 180_000;

/**
 * The trusted container owns the listener. The stock launcher mounts this
 * revision's directory read-only. Accept one peer for a single lifetime.
 * @param {string | Buffer} certificate
 * @param {string | { path?: string; receipt?: string; timeout?: number; signal?: AbortSignal }} [pathOrOptions]
 * @param {string} [receipt]
 * @param {number} [timeout]
 * @param {AbortSignal | { signal?: AbortSignal }} [signalOrOptions]
 * @returns {Promise<import("node:net").Socket>}
 */
export async function acceptStockControl(
  certificate,
  pathOrOptions = STOCK_CONTROL_SOCKET,
  receipt = "/run/strands-receipt/certificate",
  timeout = RECEIPT_TIMEOUT_MS,
  signalOrOptions,
) {
  let path = STOCK_CONTROL_SOCKET;
  let signal;
  if (typeof pathOrOptions === "object" && pathOrOptions !== null) {
    path = pathOrOptions.path ?? STOCK_CONTROL_SOCKET;
    receipt = pathOrOptions.receipt ?? "/run/strands-receipt/certificate";
    timeout = pathOrOptions.timeout ?? RECEIPT_TIMEOUT_MS;
    signal = pathOrOptions.signal;
  } else {
    path = pathOrOptions;
    signal =
      signalOrOptions && typeof signalOrOptions === "object" && "signal" in signalOrOptions
        ? signalOrOptions.signal
        : signalOrOptions;
  }
  signal?.throwIfAborted();
  // Kubelet projects the immutable receipt after the worker pins one Pod.
  // A replacement gets a different key and must never open the launch socket.
  const leaf = new X509Certificate(certificate);
  const deadline = performance.now() + timeout;
  while (true) {
    signal?.throwIfAborted();
    try {
      const pin = new X509Certificate(readFileSync(receipt));
      if (!pin.raw.equals(leaf.raw)) {
        throw new Error("Strands Box listener receipt mismatch");
      }
      break;
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new Error("Strands Box listener receipt timed out");
      }
      try {
        await delay(Math.min(500, remaining), undefined, { signal });
      } catch (delayError) {
        signal?.throwIfAborted();
        throw delayError;
      }
    }
  }
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    let settled = false;
    let acceptDeadline;
    const closeServer = () => {
      server.on("error", () => {});
      if (server.listening) {
        server.close();
      } else {
        server.once("listening", () => server.close());
      }
    };
    const cleanup = () => {
      clearTimeout(acceptDeadline);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      closeServer();
      reject(signal.reason);
    };
    const server = createServer((socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      settled = true;
      cleanup();
      server.close();
      resolve(socket);
    });
    acceptDeadline = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      closeServer();
      reject(new Error("Strands Box control connection timed out"));
    }, START_TIMEOUT_MS);
    server.maxConnections = 1;
    server.once("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(error);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    const priorMask = process.umask(0o117);
    try {
      server.listen(path);
    } finally {
      process.umask(priorMask);
    }
  });
}

/**
 * @param {string} [path]
 * @param {number} [timeout]
 * @param {AbortSignal} [signal]
 * @returns {Promise<import("node:net").Socket>}
 */
export async function connectStockControl(
  path = STOCK_CONTROL_SOCKET,
  timeout = RECEIPT_TIMEOUT_MS + START_TIMEOUT_MS,
  signal,
) {
  const deadline = performance.now() + timeout;
  do {
    signal?.throwIfAborted();
    try {
      return await new Promise((resolve, reject) => {
        const socket = connect(path);
        const onAbort = () => {
          socket.removeListener("error", onError);
          socket.removeListener("connect", onConnect);
          socket.on("error", () => {});
          socket.destroy();
          reject(signal.reason);
        };
        const onError = (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        };
        const onConnect = () => {
          signal?.removeEventListener("abort", onAbort);
          socket.removeListener("error", onError);
          resolve(socket);
        };
        socket.once("error", onError);
        socket.once("connect", onConnect);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED") {
        throw error;
      }
      try {
        await delay(Math.max(0, Math.min(100, deadline - performance.now())), undefined, {
          signal,
        });
      } catch (delayError) {
        signal?.throwIfAborted();
        throw delayError;
      }
    }
  } while (performance.now() < deadline);
  throw new Error("Strands Box control connection timed out");
}

/**
 * Pipes preserve the existing bounded Harness frame protocol and apply stream backpressure.
 * @param {import("node:net").Socket} control
 * @param {import("node:child_process").ChildProcessByStdio<import("node:stream").Writable, import("node:stream").Readable, null>} box
 */
export function pipeStockBox(control, box) {
  let exitCode;
  let killDeadline;
  function stop(code = 0) {
    if (exitCode !== undefined) return;
    exitCode = code;
    control.destroy();
    box.kill("SIGTERM");
    killDeadline = setTimeout(() => box.kill("SIGKILL"), 8000);
    killDeadline.unref();
  }
  const disconnected = () => stop(1);
  /** @type {Promise<number>} */
  const done = new Promise((resolve) => {
    box.once("error", () => finish(1));
    control.once("end", disconnected);
    control.once("close", disconnected);
    control.on("error", disconnected);
    box.stdin.on("error", disconnected);
    box.stdout.on("error", disconnected);
    box.stdout.once("end", disconnected);
    function finish(code) {
      clearTimeout(killDeadline);
      exitCode ??= code === 0 ? 0 : 1;
      control.destroy();
      // Do not wait for a descendant holding either pipe after supervisor loss.
      box.stdin.destroy();
      box.stdout.destroy();
      resolve(exitCode);
    }
    box.once("exit", finish);
  });
  control.pipe(box.stdin, { end: false });
  box.stdout.pipe(control, { end: false });
  return { stop, done };
}
