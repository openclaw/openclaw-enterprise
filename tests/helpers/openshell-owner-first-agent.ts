import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export async function runOwnerFirstAgent(
  invocation: "initial" | "repeat",
  name: string,
  env: NodeJS.ProcessEnv,
) {
  try {
    await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL("../../scripts/first-agent.ts", import.meta.url)),
        name,
        "--harness",
        "codex",
        "--control-ui",
      ],
      { env, timeout: 600_000, maxBuffer: 1024 * 1024 },
    );
  } catch (error) {
    // Both calls can reuse a saved revision. Only the caller knows which run failed.
    if (error instanceof Error) {
      Object.assign(error, { openclawCiDiagnostic: { kind: "owner-first-agent", invocation } });
    }
    throw error;
  }
}
