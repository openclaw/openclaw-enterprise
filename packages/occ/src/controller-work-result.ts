import {
  asRecord,
  immutableCopy,
  isNonEmptyString,
  isPositiveSafeInteger,
} from "@openclaw-enterprise/utils";
import {
  isComputePreparationFailureEvidence,
  type RuntimeFailureEvidence,
} from "@openclaw-enterprise/contracts";

import type { PluginDeploymentWarning } from "./controller-work.ts";
import { ScopeViolationError } from "./errors.ts";
import { recognizedRuntimeFailureValues, runtimeFailureCause } from "./runtime-failure-cause.ts";

const RUNTIME_FAILURE_IDENTIFIER = /^[A-Za-z0-9._~:@-]{1,64}$/u;
const ISO_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/u;

// Every successful parse produces an object. A string is the first validation problem.
type Parsed<T extends object> = T | string;

function requireValid<T extends object>(result: Parsed<T>): T {
  if (typeof result === "string") {
    throw new ScopeViolationError(result);
  }
  return result;
}

function isRuntimeFailureIdentifier(value: unknown): value is string {
  return typeof value === "string" && RUNTIME_FAILURE_IDENTIFIER.test(value);
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function validIsoTimestamp(value: string): boolean {
  const match = ISO_TIMESTAMP.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[7] === undefined ? 0 : Number(match[7]);
  const offsetMinute = match[8] === undefined ? 0 : Number(match[8]);
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth[month - 1]! &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

function parseRuntimeFailureEvidence(value: unknown): Parsed<RuntimeFailureEvidence> {
  const evidence = asRecord(value);
  if (evidence === undefined) {
    return "Runtime failure evidence must be an object.";
  }
  const keys = Object.keys(evidence);
  const hasCause = keys.includes("cause");
  if (
    keys.length !== (hasCause ? 5 : 4) ||
    !keys.includes("component") ||
    !keys.includes("check") ||
    !keys.includes("checkedAt") ||
    !keys.includes("code")
  ) {
    return "Runtime failure evidence has unsupported fields.";
  }
  const checkedAt = evidence.checkedAt;
  if (typeof checkedAt !== "string" || !validIsoTimestamp(checkedAt)) {
    return "Runtime failure evidence requires an ISO timestamp.";
  }
  const code = evidence.code;
  if (!isRuntimeFailureIdentifier(code)) {
    return "Runtime failure code must be a safe identifier.";
  }
  const cause = hasCause ? runtimeFailureCause(evidence.cause) : undefined;
  if (hasCause && (cause === undefined || code !== "MODEL_PROBE_FAILED")) {
    return "Runtime failure cause is invalid.";
  }
  const component = evidence.component;
  if (!isRuntimeFailureIdentifier(component)) {
    return "Runtime failure component must be a safe identifier.";
  }
  const check = evidence.check;
  if (!isRuntimeFailureIdentifier(check)) {
    return "Runtime failure check must be a safe identifier.";
  }
  return Object.freeze({
    component,
    check,
    checkedAt,
    code,
    ...(cause === undefined ? {} : { cause }),
  });
}

export function validateRuntimeFailureEvidence(value: unknown): RuntimeFailureEvidence {
  return requireValid(parseRuntimeFailureEvidence(value));
}

type FailureData = Readonly<Record<string, unknown>>;

function parseDeadlineFailure(data: unknown): Parsed<FailureData> {
  const record = asRecord(data);
  if (record === undefined) {
    return "Convergence deadline failure data must be an object.";
  }
  const keys = Object.keys(record);
  if (
    !keys.includes("timeoutMs") ||
    keys.some((key) => key !== "timeoutMs" && key !== "runtimeFailure")
  ) {
    return "Convergence deadline failure data has unsupported fields.";
  }
  const timeoutMs = record.timeoutMs;
  if (!isPositiveSafeInteger(timeoutMs)) {
    return "Convergence deadline failure data requires a positive timeout.";
  }
  const runtimeFailure = record.runtimeFailure;
  if (runtimeFailure === undefined) {
    return Object.freeze({ timeoutMs });
  }
  const evidence = parseRuntimeFailureEvidence(runtimeFailure);
  if (typeof evidence === "string") {
    return evidence;
  }
  if (evidence.cause !== undefined) {
    return "Convergence deadline failure data cannot carry a cause.";
  }
  return Object.freeze({ timeoutMs, runtimeFailure: recognizedRuntimeFailureValues(evidence) });
}

function parseFailureData(reasonCode: string, data: unknown): Parsed<FailureData> {
  if (
    reasonCode === "HARNESS_CREDENTIAL_BOOTSTRAP_FAILED" ||
    reasonCode === "HARNESS_CREDENTIAL_BOOTSTRAP_TIMEOUT"
  ) {
    const record = asRecord(data);
    if (
      record === undefined ||
      Object.keys(record).length !== 1 ||
      !Object.hasOwn(record, "preparation") ||
      !isComputePreparationFailureEvidence(record.preparation)
    ) {
      return "Compute preparation failure data has unsupported fields.";
    }
    return immutableCopy(record);
  }
  if (reasonCode === "CONVERGENCE_DEADLINE_EXCEEDED") {
    return parseDeadlineFailure(data);
  }
  if (reasonCode === "RUNTIME_MODEL_PROBE_FAILED") {
    // The held model-probe failure that ended the deployment, with its cause.
    const record = asRecord(data);
    if (
      record === undefined ||
      Object.keys(record).length !== 1 ||
      !Object.hasOwn(record, "runtimeFailure")
    ) {
      return "Model probe failure data has unsupported fields.";
    }
    const evidence = parseRuntimeFailureEvidence(record.runtimeFailure);
    if (typeof evidence === "string") {
      return evidence;
    }
    if (evidence.code !== "MODEL_PROBE_FAILED") {
      return "Model probe failure data requires its runtime failure.";
    }
    return Object.freeze({ runtimeFailure: recognizedRuntimeFailureValues(evidence) });
  }
  return "Controller work failure data is not allowed for this code.";
}

/**
 * Validates failure data before it is recorded, and again when it is read back. A runtime
 * failure value outside the vocabulary in packages/contracts/src/runtime-failure.ts is recorded,
 * and read back, as UNRECOGNIZED rather than as served (findings 1660, 1674).
 */
export function validateFailureData(reasonCode: string, data: unknown): FailureData | undefined {
  return data === undefined ? undefined : requireValid(parseFailureData(reasonCode, data));
}

const PLUGIN_ID_PATTERN = /^[A-Za-z0-9._~:@-]{1,253}$/u;
const MISSING_WARNINGS = "Successful controller work result data requires warnings.";

function parseWarningList(data: unknown): Parsed<readonly unknown[]> {
  const record = asRecord(data);
  if (record === undefined) {
    return "Successful controller work result data must be an object.";
  }
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "warnings") {
    return "Successful controller work result data has unsupported fields.";
  }
  const warnings = record.warnings;
  if (warnings === undefined) {
    return MISSING_WARNINGS;
  }
  return Array.isArray(warnings) ? warnings : "Plugin deployment warnings must be an array.";
}

function parseNextWarning(value: unknown, seen: Set<string>): Parsed<PluginDeploymentWarning> {
  const warning = asRecord(value);
  if (warning === undefined) {
    return "Plugin deployment warning must be an object.";
  }
  const keys = Object.keys(warning);
  if (
    keys.length !== 2 ||
    !keys.includes("code") ||
    !keys.includes("pluginId") ||
    (warning.code !== "PLUGIN_INSTALL_FAILED" && warning.code !== "PLUGIN_AUTH_REQUIRED") ||
    !isNonEmptyString(warning.pluginId) ||
    !PLUGIN_ID_PATTERN.test(warning.pluginId)
  ) {
    return "Plugin deployment warning is invalid.";
  }
  const parsed = Object.freeze({ code: warning.code, pluginId: warning.pluginId });
  if (seen.has(parsed.pluginId)) {
    return "Plugin deployment warnings contain duplicates.";
  }
  seen.add(parsed.pluginId);
  return parsed;
}

interface SuccessResultData {
  readonly warnings: readonly PluginDeploymentWarning[];
}

export function validateSuccessResultData(data: unknown): SuccessResultData | undefined {
  if (data === undefined) {
    return undefined;
  }
  const entries = requireValid(parseWarningList(data));
  const seen = new Set<string>();
  // Stop at the first invalid warning before reading another array element.
  const normalized = entries.map((value) => requireValid(parseNextWarning(value, seen)));
  const warnings = Object.freeze(normalized);
  // An array can override map and return undefined.
  return requireValid(warnings === undefined ? MISSING_WARNINGS : Object.freeze({ warnings }));
}
