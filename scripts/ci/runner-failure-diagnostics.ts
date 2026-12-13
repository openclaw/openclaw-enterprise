import { readFile, writeFile } from "node:fs/promises";

import {
  redactFailureDetail,
  redactLogLine,
  redactOutputLines,
  type RedactionSecrets,
} from "./failure-redaction.ts";
import { isRecord } from "./records.ts";
import { ownFailureData, projectCauseLocation } from "./reporter-diagnostics.ts";

// The private reporter emits projected fields. JSON syntax alone does not establish
// their types. Read each field where its consumer uses it, including on primitives.
export function reporterField(value: unknown, key: string): unknown {
  if (value === null || value === undefined) {
    throw new TypeError(`Cannot read properties of ${value} (reading '${key}')`);
  }
  const target: object = Object(value);
  return Reflect.get(target, key, value);
}

export function optionalReporterField(value: unknown, key: string): unknown {
  return value == null ? undefined : reporterField(value, key);
}

// Full diagnostics keep the redacted message, stack and output tail.
const maxFailureDetailFiles = 8;
const maxFailureDetailTests = 20;
const failureOutputLineChars = 1_000;
const writtenFailureDetails = new Map<string, string>();
export const failureDetailFiles: ReadonlyMap<string, string> = writtenFailureDetails;

// The reporter sends the tail as one batch, or after an interruption as batches
// newest first, each counting the lines before it; a cut can lose the oldest.
function outputTailLines(events: readonly unknown[]) {
  const batches: { lines: string[]; omitted: number }[] = [];
  for (const event of events) {
    if (reporterField(event, "type") !== "test:output") {
      continue;
    }
    const data = reporterField(event, "data");
    const rawLines = optionalReporterField(data, "lines");
    if (!Array.isArray(rawLines)) {
      continue;
    }
    const entries: readonly unknown[] = rawLines;
    const lines = entries.filter((line): line is string => typeof line === "string");
    const omitted = reporterField(data, "omitted");
    batches.push({
      lines,
      omitted:
        typeof omitted === "number" && Number.isSafeInteger(omitted) && omitted >= 0 ? omitted : 0,
    });
  }
  batches.sort((a, b) => a.omitted - b.omitted);
  return {
    lines: batches.flatMap((batch) => batch.lines),
    omitted: batches[0]?.omitted ?? 0,
  };
}

function testName(name: unknown, absolutePath: string, secrets: RedactionSecrets) {
  return name === absolutePath ? "(file)" : redactLogLine(String(name), secrets, 200);
}

export function failureDetails(
  events: readonly unknown[],
  absolutePath: string,
  secrets: RedactionSecrets,
  root: string,
) {
  return failureReports(events, absolutePath, secrets, root)?.details;
}

type ThrowLocation = { file: string; line: number; column: number };

export function failureReports(
  events: readonly unknown[],
  absolutePath: string,
  secrets: RedactionSecrets,
  root: string,
  locate?: (data: Record<string, unknown>) => ThrowLocation | undefined,
) {
  const failed = events
    .filter((event) => reporterField(event, "type") === "test:fail")
    .map((event) => reporterField(event, "data"))
    .filter((data): data is Record<string, unknown> => isRecord(data) && Boolean(data.error));
  const output = outputTailLines(events);
  // Tests a runner timeout interrupted, without the file itself.
  const interrupted = events.find((event) => reporterField(event, "type") === "test:interrupted");
  const interruptedData = optionalReporterField(interrupted, "data");
  const running = optionalReporterField(interruptedData, "running") ?? [];
  if (!Array.isArray(running)) {
    throw new TypeError("Reporter interrupted test list is not an array");
  }
  const interruptedTests: { name: string; line: number | undefined }[] = [];
  const runningTests: readonly unknown[] = running;
  for (const test of runningTests) {
    const name = optionalReporterField(test, "name");
    if (typeof name === "string" && name !== absolutePath) {
      const line = reporterField(test, "line");
      interruptedTests.push({
        name: testName(name, absolutePath, secrets),
        line: typeof line === "number" && Number.isSafeInteger(line) ? line : undefined,
      });
    }
  }
  if (failed.length === 0 && output.lines.length === 0 && interruptedTests.length === 0) {
    return undefined;
  }

  const tests = failed.slice(0, maxFailureDetailTests).map((data) => {
    const { error } = data;
    const at = locate?.(data);
    const fileNamed = data.name === absolutePath;
    // Keep ordinary full diagnostics unchanged. For file-named directives,
    // use the same checked throw site even when another failure requires full detail.
    const line =
      locate && fileNamed && (data.skip !== undefined || data.todo !== undefined)
        ? at?.line
        : (optionalReporterField(reporterField(error, "location"), "line") ?? data.line);
    const causeLocation =
      ownFailureData(data, "file") === absolutePath
        ? projectCauseLocation(ownFailureData(data, "causeLocation"))
        : undefined;
    const kind = data.testType === "suite" ? "(suite)" : "(test)";
    return {
      full: {
        name: testName(data.name, absolutePath, secrets),
        line,
        ...redactFailureDetail(error, secrets, root),
        ...(causeLocation ? { causeLocation } : {}),
      },
      // New reports must not inherit arbitrary text from the full record.
      limited: {
        name: fileNamed ? "(file)" : kind,
        file: at?.file,
        line: at?.line,
        column: at?.column,
      } as const,
    };
  });
  const omittedTests = failed.length - tests.length;
  return {
    details: {
      ...(interruptedTests.length > 0 ? { interruptedTests } : {}),
      tests: tests.map((test) => test.full),
      omittedTests,
      output: {
        lines: redactOutputLines(output.lines, secrets, root, failureOutputLineChars),
        omittedLines: output.omitted,
      },
    },
    directiveDetails: {
      locationsOnly: true as const,
      tests: tests.map((test) => test.limited),
      omittedTests,
      output: { lines: [], omittedLines: output.omitted + output.lines.length },
    },
  };
}

export type FailureReports = NonNullable<ReturnType<typeof failureReports>>;
type FailureDetails = FailureReports["details"];
type FailureReportEntry =
  | {
      reason: "prepare";
      error: { name: string; message?: string | undefined; stack?: string | undefined };
    }
  | ({ reason: "failed" } & FailureDetails)
  | ({ reason: "failed" } & FailureReports["directiveDetails"])
  | ({
      reason: "timeout";
      timeoutMs: number;
      laneDeadline?: true;
      elapsedMs: number | undefined;
    } & FailureDetails);

// Shares the diagnostics file with the k3d capture; keep it out of other setup.
export async function recordFailure(
  setup: (step: () => Promise<void>) => Promise<void>,
  statePath: string,
  lane: string,
  file: string,
  details: FailureReportEntry,
  preparationId: string,
) {
  await setup(async () => {
    const diagnosticsPath = `${statePath}.diagnostics.json`;
    let report: Record<string, unknown> = { lane, preparationId };
    try {
      const previous: unknown = JSON.parse(await readFile(diagnosticsPath, "utf8"));
      if (
        isRecord(previous) &&
        previous.lane === lane &&
        previous.preparationId === preparationId
      ) {
        report = previous;
      }
    } catch {
      // The first failed file (or passing k3d file) starts the report.
    }
    const failures = report.failures ?? [];
    const entry = { file, capturedAt: new Date().toISOString(), ...details };
    if (Number(reporterField(failures, "length")) >= maxFailureDetailFiles) {
      // New location records must never crowd an existing full failure out
      // of the bounded report. Keep the earliest locations that still fit.
      if (!("locationsOnly" in details) && Array.isArray(failures)) {
        const index = failures.findLastIndex(isLocationRecord);
        if (index >= 0) {
          failures.splice(index, 1);
          failures.push(entry);
        }
      }
      const omitted = report.omittedFailureFiles ?? 0;
      report.omittedFailureFiles =
        typeof omitted === "object" || typeof omitted === "string"
          ? String(omitted) + "1"
          : Number(omitted) + 1;
    } else {
      if (!Array.isArray(failures) && typeof failures !== "string") {
        throw new TypeError("Previous diagnostic failures are not iterable");
      }
      const previousFailures: readonly unknown[] | string = failures;
      report.failures = [...previousFailures, entry];
    }
    await writeFile(diagnosticsPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    const description =
      Array.isArray(report.failures) && report.failures.some(isLocationRecord)
        ? "failure diagnostics"
        : "whole failure messages, stacks and output tails";
    writtenFailureDetails.set(diagnosticsPath, description);
  }).catch(() => {
    console.error(`[run:${lane}] failure details unavailable for ${file}`);
  });
}

function isLocationRecord(value: unknown) {
  return isRecord(value) && value.locationsOnly === true;
}
