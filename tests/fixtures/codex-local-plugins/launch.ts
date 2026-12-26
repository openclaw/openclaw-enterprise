import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { nativeProbe } from "./client.ts";

export interface FixtureSetup {
  configuration: string;
  tokenDigest?: string;
}

const setup: FixtureSetup = JSON.parse(await readFile("/fixture/setup.json", "utf8"));
process.env = {
  PATH: process.env.PATH,
  HOME: "/tmp/home",
  CODEX_HOME: "/tmp/home/.codex",
};
await mkdir(process.env.CODEX_HOME!, { recursive: true });
await mkdir("/tmp/workspace", { recursive: true });
assert.deepEqual(await readdir(process.env.CODEX_HOME!), [], "native home starts empty");
await writeFile(process.env.CODEX_HOME + "/config.toml", setup.configuration);
if (setup.tokenDigest !== undefined) {
  // Use the stock listener to inspect the empty selection without a model credential.
  const server = spawn(
    "codex",
    [
      "-c",
      'otel.exporter="none"',
      "app-server",
      "--listen",
      "ws://127.0.0.1:4500",
      "--ws-auth",
      "capability-token",
      "--ws-token-sha256",
      setup.tokenDigest,
    ],
    { cwd: "/tmp/workspace", stdio: "inherit" },
  );
  server.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
} else {
  await nativeProbe("stock");
}
