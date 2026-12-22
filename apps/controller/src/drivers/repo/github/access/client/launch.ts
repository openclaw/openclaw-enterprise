import { spawn } from "node:child_process";
import { constants } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readClientConfiguration } from "./config.ts";
import { singleSessionGitConfiguration } from "./native-git.ts";

async function launchGit(directory: string, args: string[]): Promise<number> {
  const sessionDirectory = resolve(directory);
  const configuration = await readClientConfiguration(sessionDirectory);
  const settings = singleSessionGitConfiguration(configuration, sessionDirectory);
  return await new Promise<number>((resolveExit, reject) => {
    const child = spawn("/usr/bin/git", [...settings.flatMap((entry) => ["-c", entry]), ...args], {
      stdio: "inherit",
    });
    const forward = (signal: NodeJS.Signals): void => {
      child.kill(signal);
    };
    const interrupt = (): void => forward("SIGINT");
    const terminate = (): void => forward("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    const cleanup = (): void => {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    };
    child.once("error", () => {
      cleanup();
      reject(new Error("client-execution-failed"));
    });
    child.once("exit", (code, signal) => {
      cleanup();
      resolveExit(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1));
    });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [directory, command, ...args] = process.argv.slice(2);
  if (!directory || command !== "git") {
    process.stderr.write("Usage: repository-client SESSION_DIRECTORY git ARGS...\n");
    process.exitCode = 1;
  } else {
    launchGit(directory, args)
      .then((code) => {
        process.exitCode = code;
      })
      .catch(() => {
        process.stderr.write("repository-client-failed\n");
        process.exitCode = 1;
      });
  }
}
