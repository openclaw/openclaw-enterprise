/** Test for non-whitespace content; do not trim the caller's value. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** A GUID in any letter case, as Microsoft writes app, tenant and Entra object IDs. */
export const GUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

export function isGuid(value: unknown): value is string {
  return typeof value === "string" && new RegExp(GUID_PATTERN).test(value);
}

/** The audit reason bound shared by the worker and the one-shot lifecycle path. */
export const MAX_COMPUTE_FAILURE_MESSAGE_LENGTH = 256;

/**
 * A bounded, printable Driver reason safe for persisted evidence. JSON serialization must keep
 * it valid jsonb text, so unpaired UTF-16 surrogates are refused: iterating with `[...value]`
 * yields code points, and a valid surrogate pair becomes one code point above 0xFFFF.
 */
export function printableComputeFailureMessage(value: string): boolean {
  return (
    value.length <= MAX_COMPUTE_FAILURE_MESSAGE_LENGTH &&
    [...value].every((character) => {
      const codePoint = character.codePointAt(0)!;
      return codePoint >= 32 && codePoint !== 127 && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
    })
  );
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Whether a host's last label (before one trailing dot) is a decimal or `0x` hex number, the
 * WHATWG URL "ends in a number" rule. The URL parser then reads the whole host as an IPv4
 * address, and `inet_aton`-style resolvers such as glibc's turn `0xa.0.0.5` or `0x7f.0x1` into
 * one, so a host checked as a DNS name must not end in one.
 */
export function numericLastLabel(host: string): boolean {
  const labels = host.split(".");
  if (labels.length > 1 && labels.at(-1) === "") {
    labels.pop();
  }
  return /^(?:0x[0-9a-f]*|[0-9]+)$/i.test(labels.at(-1) ?? "");
}
