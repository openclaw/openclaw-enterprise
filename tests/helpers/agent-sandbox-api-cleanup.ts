import { failureSecrets, redactOutputLine } from "../../scripts/ci/failure-redaction.ts";
import { asRecord } from "../../packages/utils/src/index.ts";

function safeMessage(value: unknown): string {
  return redactOutputLine(
    typeof value === "string" ? value : "Unavailable",
    failureSecrets([process.env]),
    process.cwd(),
    300,
  );
}

export function sandboxApiStatus(
  action: string,
  response: { status: number; body: unknown },
): string {
  const error = asRecord(asRecord(response.body)?.error);
  if (!error) {return `${action}: HTTP ${response.status}`;}
  const code =
    typeof error?.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(error.code)
      ? error.code
      : "UNAVAILABLE";
  const message = error?.message === undefined ? "" : `: ${safeMessage(error.message)}`;
  return `${action}: HTTP ${response.status} ${code}${message}`;
}

function safeFailure(error: unknown, fallback: string): Error {
  const candidate = asRecord(error);
  const message = error instanceof Error ? error.message : candidate?.message;
  return new Error(`${fallback}: ${safeMessage(message)}`);
}

/** Preserve the first failure and report a separate cleanup failure without raw errors. */
export async function runSandboxApiWithCleanup(
  run: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  let primary: Error | undefined;
  let cleanupFailure: Error | undefined;
  try {
    await run();
  } catch (error) {
    primary = safeFailure(error, "Provisioning failed");
  }
  try {
    await cleanup();
  } catch (error) {
    cleanupFailure = safeFailure(error, "Cleanup failed; preserve the disposable tenant");
  }
  if (primary && cleanupFailure) {
    throw new AggregateError([primary, cleanupFailure], "Provisioning and cleanup failed.");
  }
  if (primary) {throw primary;}
  if (cleanupFailure) {throw cleanupFailure;}
}
