import { type ChildProcess, spawn } from "node:child_process";
import { createInterface, type Interface } from "node:readline";

import type { PluginCatalogEntry } from "@openclaw-enterprise/contracts";
import { NotImplementedError } from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";

import { codexCatalogEntries, type CodexPluginCatalogReader } from "./runtime-translator.ts";

type NativeCodexPluginCatalogReaderOptions = {
  readonly codexExecutable: string;
  readonly codexHome: string;
  readonly requestTimeoutMs?: number;
};

type JsonRpcRequest = {
  readonly id: number;
  readonly method: string;
  readonly params?: unknown;
};

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
// How long a Codex app-server gets to exit after SIGTERM before SIGKILL.
const CHILD_KILL_GRACE_MS = 1_000;

function groupIsGone(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") {
      return;
    }
    try {
      process.kill(pid, signal);
    } catch {
      // The direct child is already gone.
    }
  }
}

// The launcher and any app-server it leaves in its process group share the reader's
// pipes. Closing those pipes before the group is gone lets the caller exit while the
// descendant keeps running; leaving them open keeps the caller alive after the launcher exits.
function releaseCatalogProcess(child: ChildProcess, output: Interface): void {
  const closePipes = () => {
    output.close();
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  const pid = child.pid;
  if (pid === undefined) {
    closePipes();
    return;
  }
  if (process.platform === "win32") {
    if (child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The direct child is already gone.
        }
      }, CHILD_KILL_GRACE_MS);
      kill.unref();
      child.once("exit", () => {
        clearTimeout(kill);
        closePipes();
      });
      try {
        child.kill("SIGTERM");
      } catch {
        clearTimeout(kill);
        closePipes();
      }
      return;
    }
    closePipes();
    return;
  }
  signalProcessGroup(pid, "SIGTERM");
  if (groupIsGone(pid)) {
    closePipes();
    return;
  }
  let released = false;
  const stop = () => {
    if (released) {
      return;
    }
    released = true;
    clearInterval(watch);
    clearTimeout(kill);
    closePipes();
  };
  const kill = setTimeout(() => {
    signalProcessGroup(pid, "SIGKILL");
    // A killed descendant can remain a zombie when PID 1 does not reap it.
    // kill(-pid, 0) still succeeds, so waiting for the group to disappear
    // would keep this caller alive.
    stop();
  }, CHILD_KILL_GRACE_MS);
  const watch = setInterval(() => {
    if (groupIsGone(pid)) {
      stop();
    }
  }, 50);
}

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new NotImplementedError("codex-plugin-catalog-discovery", `${path} is required.`);
  }
  return value;
}

function requestTimeout(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 60_000) {
    throw new NotImplementedError(
      "codex-plugin-catalog-discovery",
      "Codex plugin catalog requestTimeoutMs must be between 1 and 60000.",
    );
  }
  return value as number;
}

function ensureAuthenticated(accountResponse: unknown): void {
  const response = asRecord(accountResponse);
  const account = asRecord(response?.account);
  if (account === undefined) {
    throw new NotImplementedError(
      "codex-plugin-catalog-discovery",
      "Codex plugin catalog discovery requires an authenticated configured Codex home.",
    );
  }
  if (account.type !== "chatgpt") {
    throw new NotImplementedError(
      "codex-plugin-catalog-discovery",
      "Codex plugin catalog discovery requires a ChatGPT/Codex-backed account; API-key authentication cannot discover remote plugins.",
    );
  }
}

// A well-formed JSON-RPC envelope can still carry a malformed plugin/list result. Keep it
// in the discovery failure path instead of reading it as an empty catalog or a plain Error.
function catalogEntries(listResponse: unknown): readonly PluginCatalogEntry[] {
  const invalid = () =>
    new NotImplementedError(
      "codex-plugin-catalog-discovery",
      "Codex plugin catalog discovery returned an invalid plugin catalog.",
    );
  const response = asRecord(listResponse);
  if (response === undefined || !Array.isArray(response.marketplaces)) {
    throw invalid();
  }
  try {
    return codexCatalogEntries(response);
  } catch {
    throw invalid();
  }
}

export class NativeCodexPluginCatalogReader implements CodexPluginCatalogReader {
  private readonly codexExecutable: string;
  private readonly codexHome: string;
  private readonly requestTimeoutMs: number;

  constructor(options: NativeCodexPluginCatalogReaderOptions) {
    this.codexExecutable = requiredString(options.codexExecutable, "codexExecutable");
    this.codexHome = requiredString(options.codexHome, "codexHome");
    this.requestTimeoutMs = requestTimeout(options.requestTimeoutMs);
  }

  async listCatalog(signal?: AbortSignal): Promise<readonly PluginCatalogEntry[]> {
    const [, account, plugins] = await this.requestSequence(
      [
        {
          id: 1,
          method: "initialize",
          params: {
            clientInfo: {
              name: "openclaw-enterprise-plugin-catalog",
              title: "OpenClaw Enterprise Plugin Catalog",
              version: "1.0.0",
            },
            capabilities: { experimentalApi: true },
          },
        },
        { id: 2, method: "account/read", params: { refreshToken: false } },
        { id: 3, method: "plugin/list", params: {} },
      ],
      signal,
    );
    ensureAuthenticated(account);
    return catalogEntries(plugins);
  }

  private async requestSequence(
    requests: readonly JsonRpcRequest[],
    signal: AbortSignal | undefined,
  ): Promise<readonly unknown[]> {
    if (signal?.aborted) {
      throw new NotImplementedError(
        "codex-plugin-catalog-discovery",
        "Codex plugin catalog discovery was aborted.",
      );
    }
    return await new Promise((resolve, reject) => {
      // A new process group lets teardown reach an app-server the launcher spawned
      // and then exited, without signaling this controller. Windows keeps the
      // direct-child fallback because it has no POSIX process groups.
      const child = spawn(
        this.codexExecutable,
        ["-c", "features.plugins=true", "-c", "features.remote_plugin=true", "app-server"],
        {
          detached: process.platform !== "win32",
          env: { ...process.env, CODEX_HOME: this.codexHome },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      if (child.stdout === null || child.stderr === null || child.stdin === null) {
        reject(
          new NotImplementedError(
            "codex-plugin-catalog-discovery",
            "Codex plugin catalog discovery could not start the configured Codex executable.",
          ),
        );
        return;
      }
      const output = createInterface({ input: child.stdout });
      const results: unknown[] = [];
      let next = 0;
      let settled = false;
      const timeout = setTimeout(() => {
        finish(
          new NotImplementedError(
            "codex-plugin-catalog-discovery",
            "Codex plugin catalog discovery timed out.",
          ),
        );
      }, this.requestTimeoutMs);
      const abort = () => {
        finish(
          new NotImplementedError(
            "codex-plugin-catalog-discovery",
            "Codex plugin catalog discovery was aborted.",
          ),
        );
      };
      signal?.addEventListener("abort", abort, { once: true });

      const finish = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        releaseCatalogProcess(child, output);
        if (error) {
          reject(error);
        } else {
          resolve(results);
        }
      };

      const write = (message: unknown) => {
        if (!settled) {
          child.stdin.write(JSON.stringify(message) + "\n");
        }
      };

      const sendNext = () => {
        write(requests[next]);
      };

      const sendInitialized = () => {
        write({ method: "initialized", params: {} });
      };

      // Codex can close its input or exit before reading a request (EPIPE). Without a
      // listener that write error is uncaught and ends this whole process.
      child.stdin.on("error", () => {
        finish(
          new NotImplementedError(
            "codex-plugin-catalog-discovery",
            "Codex plugin catalog discovery could not send its request to Codex.",
          ),
        );
      });

      output.on("line", (line) => {
        let message: Record<string, unknown> | undefined;
        try {
          message = asRecord(JSON.parse(line));
        } catch {
          // Invalid JSON and non-object envelopes share the discovery failure below.
        }
        if (message === undefined) {
          finish(
            new NotImplementedError(
              "codex-plugin-catalog-discovery",
              "Codex plugin catalog discovery returned an invalid JSON-RPC response.",
            ),
          );
          return;
        }
        if (message.id !== requests[next]?.id) {
          return;
        }
        if (message.error !== undefined) {
          // The app-server's own message can name paths under the Codex home, and this
          // text becomes the 501 response body, so only our request method is named.
          // The reader has no logger to keep the detail server-side.
          finish(
            new NotImplementedError(
              "codex-plugin-catalog-discovery",
              `Codex plugin catalog discovery failed during ${requests[next]?.method}.`,
            ),
          );
          return;
        }
        results.push(message.result);
        if (requests[next]?.method === "initialize") {
          sendInitialized();
        }
        next += 1;
        if (next >= requests.length) {
          finish();
        } else {
          sendNext();
        }
      });

      child.stderr.resume();
      child.on("error", () => {
        finish(
          new NotImplementedError(
            "codex-plugin-catalog-discovery",
            "Codex plugin catalog discovery could not start the configured Codex executable.",
          ),
        );
      });
      child.on("exit", (code) => {
        if (settled) {
          return;
        }
        finish(
          new NotImplementedError(
            "codex-plugin-catalog-discovery",
            `Codex plugin catalog discovery exited before responding${
              code === null ? "" : ` with status ${code}`
            }.`,
          ),
        );
      });

      sendNext();
    });
  }
}
