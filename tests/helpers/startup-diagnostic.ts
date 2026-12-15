import assert from "node:assert/strict";
import { asRecord } from "../../packages/utils/src/index.ts";

type StartupEvent = "startup-error" | "worker.startup-error";

export function startupDiagnostic(
  stderr: string,
  event: StartupEvent,
): { code: string; details: unknown; reason: unknown } {
  const lines = stderr
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const value: unknown = JSON.parse(line);
      const record = asRecord(value);
      assert.ok(record, "startup log must contain JSON records");
      return record;
    });
  const diagnostic = lines.find((line) => line.event === event);
  assert.ok(
    diagnostic && typeof diagnostic.code === "string",
    `startup log must include a code for ${event}`,
  );
  return { code: diagnostic.code, details: diagnostic.details, reason: diagnostic.reason };
}
