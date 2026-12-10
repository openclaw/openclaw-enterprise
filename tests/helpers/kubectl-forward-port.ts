import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

export function kubectlForwardPortParser(): (chunk: Buffer) => number | undefined {
  let pendingLine: string | null = "";
  return (chunk) => {
    const lines = chunk.toString().split("\n");
    const tail = lines.pop() ?? "";
    for (const line of lines) {
      if (pendingLine !== null) {
        const port = Number(
          /^Forwarding from 127\.0\.0\.1:(\d{1,5}) -> \d{1,5}\r?$/.exec(pendingLine + line)?.[1],
        );
        if (port > 0 && port <= 65_535) {
          return port;
        }
      }
      pendingLine = "";
    }
    if (pendingLine !== null) {
      pendingLine += tail;
      // Discard an overlong line through its next newline without retaining it.
      if (pendingLine.length > 64) {
        pendingLine = null;
      }
    }
    return undefined;
  };
}

export async function waitForKubectlForwardPort(child: ChildProcess & { stdout: Readable }) {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const readPort = kubectlForwardPortParser();
  const onData = (chunk: Buffer) => {
    const port = readPort(chunk);
    if (port !== undefined) {
      resolve(port);
    }
  };
  const onExit = () => {
    const status = child.signalCode ?? child.exitCode;
    reject(new Error(`kubectl port-forward exited before readiness (${status})`));
  };
  const onError = ({ code }: NodeJS.ErrnoException) => {
    const detail = code === "ENOENT" || code === "EACCES" || code === "EPERM" ? ` (${code})` : "";
    reject(new Error(`Cannot launch kubectl port-forward${detail}`));
  };
  const onEnd = () => reject(new Error("kubectl port-forward output ended before readiness"));
  const timer = setTimeout(() => {
    reject(new Error("kubectl port-forward did not become ready"));
  }, 30_000);
  child.once("error", onError);
  child.once("exit", onExit);
  child.stdout.once("error", onEnd);
  child.stdout.once("end", onEnd);
  child.stdout.once("close", onEnd);
  child.stdout.on("data", onData);
  try {
    if (child.exitCode !== null || child.signalCode !== null) {
      onExit();
    } else if (child.stdout.readableEnded || child.stdout.destroyed) {
      onEnd();
    }
    return await promise;
  } finally {
    clearTimeout(timer);
    child.off("error", onError);
    child.off("exit", onExit);
    child.stdout.off("error", onEnd);
    child.stdout.off("end", onEnd);
    child.stdout.off("close", onEnd);
    child.stdout.off("data", onData);
    child.stdout.resume();
  }
}
