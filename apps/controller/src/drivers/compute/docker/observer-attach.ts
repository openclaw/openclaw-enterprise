import type { ObserverReadinessEvidence } from "@openclaw-enterprise/contracts";

export interface ObserverAttachBounds {
  readonly maximumStdoutBytes: number;
  readonly maximumStderrBytes: number;
}

export interface DecodedObserverAttach {
  readonly stdout: Buffer;
  readonly stderr: Buffer;
}

export function decodeObserverAttachFrames(
  input: Buffer,
  bounds: Readonly<ObserverAttachBounds>,
): DecodedObserverAttach {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let offset = 0;

  while (offset < input.length) {
    if (input.length - offset < 8) {
      throw new Error("Docker observer attach frame header is truncated.");
    }
    const stream = input[offset];
    const length = input.readUInt32BE(offset + 4);
    offset += 8;
    if (input.length - offset < length) {
      throw new Error("Docker observer attach frame payload is truncated.");
    }
    const payload = input.subarray(offset, offset + length);
    offset += length;

    if (stream === 1) {
      stdoutBytes += length;
      if (stdoutBytes > bounds.maximumStdoutBytes) {
        throw new Error("Docker observer stdout exceeded its byte limit.");
      }
      stdout.push(payload);
      continue;
    }
    if (stream === 2) {
      stderrBytes += length;
      if (stderrBytes > bounds.maximumStderrBytes) {
        throw new Error("Docker observer stderr exceeded its byte limit.");
      }
      stderr.push(payload);
      continue;
    }
    throw new Error("Docker observer attach stream identifier is unsupported.");
  }

  return { stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) };
}

export interface ObserverLifecycleBounds {
  readonly maximumCaptureBytes: number;
  readonly maximumDurationMs?: number;
  readonly maximumCapturedRecords?: number;
  readonly maximumEncodedOutputBytes?: number;
}

export interface DecodedObserverLifecycle {
  readonly readiness: Record<string, unknown>;
  readonly captures: readonly Record<string, unknown>[];
  readonly captureBytes: Buffer;
  readonly terminal: Record<string, unknown>;
}

function requireExactFields(
  record: Record<string, unknown>,
  expected: readonly string[],
  name: string,
): void {
  const actual = Object.keys(record).sort();
  const required = [...expected].sort();
  if (
    actual.length !== required.length ||
    actual.some((field, index) => field !== required[index])
  ) {
    throw new Error(`Docker observer ${name} record does not match its exact schema.`);
  }
}

function requireNonEmptyString(value: unknown, name: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Docker observer ${name} must be a non-empty string.`);
  }
}

function requireNonNegativeSafeInteger(value: unknown, name: string): void {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`Docker observer ${name} must be a non-negative safe integer.`);
  }
}

const CANONICAL_TIMESTAMP =
  /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;

function requireTimestamp(value: unknown, name: string): number {
  requireNonEmptyString(value, name);
  if (CANONICAL_TIMESTAMP.test(value as string) === false) {
    throw new Error(`Docker observer ${name} is not a canonical timestamp.`);
  }
  const parsed = Date.parse(value as string);
  if (Number.isFinite(parsed) === false) {
    throw new Error(`Docker observer ${name} is not a valid timestamp.`);
  }
  return parsed;
}

function requireOutcome(value: unknown, name: string): void {
  if (!["succeeded", "failed", "cancelled", "timed_out"].includes(value as string)) {
    throw new Error(`Docker observer ${name} is invalid.`);
  }
}

function requireBoundsReached(value: unknown): void {
  if (!Array.isArray(value)) {
    throw new Error("Docker observer boundsReached must be an array.");
  }
  const admitted = new Set(["duration", "record_count", "encoded_output"]);
  if (value.some((bound) => typeof bound !== "string" || !admitted.has(bound))) {
    throw new Error("Docker observer boundsReached contains an invalid value.");
  }
  if (new Set(value).size !== value.length) {
    throw new Error("Docker observer boundsReached contains a duplicate value.");
  }
}

export function decodeObserverReadinessRecord(stdout: Buffer): Readonly<ObserverReadinessEvidence> {
  if (stdout.length > 4096) {
    throw new Error("Docker observer readiness record exceeded its byte limit.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  } catch {
    throw new Error("Docker observer readiness stdout is not valid UTF-8.");
  }
  if (!text.endsWith("\n")) {
    throw new Error("Docker observer readiness record is unterminated.");
  }
  const lines = text.split("\n");
  lines.pop();
  if (lines.length !== 1) {
    throw new Error("Docker observer readiness stdout must contain exactly one record.");
  }
  const readiness = JSON.parse(lines[0]!) as Record<string, unknown>;
  if (readiness.type !== "readiness") {
    throw new Error("Docker observer readiness record is missing.");
  }
  requireExactFields(
    readiness,
    ["type", "targetContainerId", "interfaceName", "filterIdentity", "readyAt"],
    "readiness",
  );
  requireNonEmptyString(readiness.targetContainerId, "targetContainerId");
  requireNonEmptyString(readiness.interfaceName, "interfaceName");
  requireNonEmptyString(readiness.filterIdentity, "filterIdentity");
  requireTimestamp(readiness.readyAt, "readyAt");
  return Object.freeze({
    targetContainerId: readiness.targetContainerId as string,
    interfaceName: readiness.interfaceName as string,
    filterIdentity: readiness.filterIdentity as string,
    readyAt: readiness.readyAt as string,
  });
}

export function decodeObserverLifecycleRecords(
  stdout: Buffer,
  bounds: Readonly<ObserverLifecycleBounds>,
): DecodedObserverLifecycle {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
  } catch {
    throw new Error("Docker observer stdout is not valid UTF-8.");
  }
  const lines = text.split("\n");
  if (lines.pop() !== "") {
    throw new Error("Docker observer stdout has an unterminated final record.");
  }
  if (Buffer.byteLength(lines[0] ?? "") + 1 > 4096) {
    throw new Error("Docker observer readiness record exceeded its byte limit.");
  }
  if (Buffer.byteLength(lines[lines.length - 1] ?? "") + 1 > 4096) {
    throw new Error("Docker observer terminal record exceeded its byte limit.");
  }
  const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const readiness = records[0];
  const terminal = records[records.length - 1];
  if (readiness?.type !== "readiness") {
    throw new Error("Docker observer readiness record is missing.");
  }
  if (terminal?.type !== "terminal") {
    throw new Error("Docker observer terminal record is missing.");
  }
  requireExactFields(
    readiness,
    ["type", "targetContainerId", "interfaceName", "filterIdentity", "readyAt"],
    "readiness",
  );
  requireExactFields(
    terminal,
    [
      "type",
      "startedAt",
      "captureDeadlineAt",
      "captureStoppedAt",
      "terminalCompletedAt",
      "startOutcome",
      "stopOutcome",
      "boundsReached",
      "capturedRecordCount",
      "encodedOutputBytes",
    ],
    "terminal",
  );
  requireNonEmptyString(readiness.targetContainerId, "targetContainerId");
  requireNonEmptyString(readiness.interfaceName, "interfaceName");
  requireNonEmptyString(readiness.filterIdentity, "filterIdentity");
  requireNonEmptyString(readiness.readyAt, "readyAt");
  requireNonEmptyString(terminal.startedAt, "startedAt");
  requireNonEmptyString(terminal.captureDeadlineAt, "captureDeadlineAt");
  requireNonEmptyString(terminal.captureStoppedAt, "captureStoppedAt");
  requireNonEmptyString(terminal.terminalCompletedAt, "terminalCompletedAt");
  const readyAt = requireTimestamp(readiness.readyAt, "readyAt");
  const startedAt = requireTimestamp(terminal.startedAt, "startedAt");
  const captureDeadlineAt = requireTimestamp(terminal.captureDeadlineAt, "captureDeadlineAt");
  const captureStoppedAt = requireTimestamp(terminal.captureStoppedAt, "captureStoppedAt");
  const terminalCompletedAt = requireTimestamp(terminal.terminalCompletedAt, "terminalCompletedAt");
  if (readyAt > startedAt) {
    throw new Error("Docker observer readiness follows capture start.");
  }
  if (
    bounds.maximumDurationMs !== undefined &&
    captureDeadlineAt !== startedAt + bounds.maximumDurationMs
  ) {
    throw new Error("Docker observer capture deadline does not match the admitted duration.");
  }
  if (captureStoppedAt < startedAt) {
    throw new Error("Docker observer capture stopped before it started.");
  }
  if (captureStoppedAt > captureDeadlineAt) {
    throw new Error("Docker observer capture stopped after its deadline.");
  }
  if (terminalCompletedAt < captureStoppedAt) {
    throw new Error("Docker observer terminal completion precedes capture stop.");
  }
  requireOutcome(terminal.startOutcome, "startOutcome");
  if (terminal.startOutcome !== "succeeded") {
    throw new Error("Docker observer readiness requires a succeeded start outcome.");
  }
  requireOutcome(terminal.stopOutcome, "stopOutcome");
  requireBoundsReached(terminal.boundsReached);
  requireNonNegativeSafeInteger(terminal.capturedRecordCount, "capturedRecordCount");
  requireNonNegativeSafeInteger(terminal.encodedOutputBytes, "encodedOutputBytes");
  const captures = records.slice(1, -1);
  if (captures.some((record) => record.type !== "capture")) {
    throw new Error("Docker observer lifecycle record is out of order.");
  }
  for (const capture of captures) {
    requireExactFields(capture, ["type", "observedAt", "queryName", "queryType"], "capture");
  }
  for (const capture of captures) {
    const observedAt = requireTimestamp(capture.observedAt, "observedAt");
    if (observedAt < startedAt || observedAt > captureStoppedAt) {
      throw new Error("Docker observer capture timestamp is outside the capture interval.");
    }
    requireNonEmptyString(capture.queryName, "queryName");
    requireNonNegativeSafeInteger(capture.queryType, "queryType");
    if ((capture.queryType as number) > 65535) {
      throw new Error("Docker observer queryType exceeds uint16.");
    }
  }
  if (terminal.capturedRecordCount !== captures.length) {
    throw new Error("Docker observer captured record count does not match decoded evidence.");
  }
  if (
    bounds.maximumCapturedRecords !== undefined &&
    terminal.capturedRecordCount > bounds.maximumCapturedRecords
  ) {
    throw new Error("Docker observer captured record count exceeded the admitted maximum.");
  }
  const captureBytes = Buffer.from(
    captures.map((record) => JSON.stringify(record) + "\n").join(""),
  );
  const captureByteLength = captureBytes.length;
  if (terminal.encodedOutputBytes !== captureByteLength) {
    throw new Error("Docker observer encoded output bytes do not match decoded evidence.");
  }
  if (
    bounds.maximumEncodedOutputBytes !== undefined &&
    terminal.encodedOutputBytes > bounds.maximumEncodedOutputBytes
  ) {
    throw new Error("Docker observer encoded output bytes exceeded the admitted maximum.");
  }
  if (captureByteLength > bounds.maximumCaptureBytes) {
    throw new Error("Docker observer capture evidence exceeded its byte limit.");
  }
  const reached = new Set(terminal.boundsReached as string[]);
  const requireBound = (name: string, expected: boolean) => {
    if (reached.has(name) !== expected) {
      throw new Error(
        `Docker observer ${name} bound marker is inconsistent with terminal evidence.`,
      );
    }
  };
  requireBound("duration", captureStoppedAt === captureDeadlineAt);
  if (bounds.maximumCapturedRecords !== undefined) {
    requireBound("record_count", terminal.capturedRecordCount === bounds.maximumCapturedRecords);
  }
  if (bounds.maximumEncodedOutputBytes !== undefined) {
    requireBound(
      "encoded_output",
      terminal.encodedOutputBytes === bounds.maximumEncodedOutputBytes,
    );
  }
  return { readiness, captures, captureBytes, terminal };
}
