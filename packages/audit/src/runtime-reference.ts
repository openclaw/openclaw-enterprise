import { createHash } from "node:crypto";

export const REDACTED = "[REDACTED]";
const SENSITIVE_VALUE =
  /(?:\bBearer\s+[\w.+/=-]+|\b(?:sk-ant-|sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-|xapp-|glpat-)[A-Za-z0-9_-]{8,})/gi;
const SENSITIVE_TOKEN =
  /(?:\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{8,}\b|\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b)/gu;
const CONTROL_CHARACTER = /\p{Cc}/gu;

export function redactAuditText(value: string): string {
  return value
    .replace(SENSITIVE_VALUE, REDACTED)
    .replace(SENSITIVE_TOKEN, REDACTED)
    .replace(CONTROL_CHARACTER, " ");
}

/** Keep readable Gateway IDs when the audit record can store them exactly. */
export function runtimeAuditReference(value: string): string {
  if (
    /^[^\s\p{Cs}]{1,256}$/u.test(value) &&
    !/^sha256:[0-9a-f]{64}$/.test(value) &&
    redactAuditText(value) === value
  ) {
    return value;
  }
  // Reserve the digest format above for generated references. JSON preserves lone surrogates.
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}
