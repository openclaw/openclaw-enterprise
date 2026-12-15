import { isIPv4 } from "node:net";

// Match the URL parser's leading and trailing C0 controls and spaces. String.trim()
// would also drop Unicode spaces that the parser keeps or rejects.
export function stripUrlEdges(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) <= 0x20) {
    end -= 1;
  }
  return value.slice(start, end);
}

// URL parsing drops empty user info (https://@host), tabs and newlines.
// Look for an @ in the written authority, not in the normalized URL.
export function writtenUserinfo(value: string): boolean {
  return /^[a-z][a-z\d+.-]*:[/\\]*[^/\\?#]*@/i.test(stripUrlEdges(value).replace(/[\t\n\r]/g, ""));
}

/**
 * Read the written hostname before URL parsing decodes escapes or expands IPv4.
 * Gateway and workspace URL checks can run before user info is validated.
 * Profiles reject it separately: skipping to an @ in a backslash path could
 * hide the real host from the installer's percent-encoding check.
 */
export function writtenUrlHost(
  raw: string,
  userinfo: "skip-userinfo" | "no-userinfo",
): string | undefined {
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]+)/i.exec(raw)?.[1];
  if (authority === undefined) {
    return undefined;
  }
  // Skip user info only if a host follows it. A trailing @ can be part of a
  // path, as in a workspace URL ending in :8443\@.
  const hostPort =
    userinfo === "skip-userinfo" ? authority.replace(/^[^@]*@(?=[^:])/, "") : authority;
  return /^(?:\[[^\]]+\]|[^:]+)/.exec(hostPort)?.[0];
}

/**
 * Check the spelling before saving or dialing an endpoint. Node reads the last
 * octet of 10.0.0.010 as octal and expands the shorthand 10.8. Both become
 * 10.0.0.8, so checking the parsed IP alone could silently select a different
 * server than the operator intended. Callers handle invalid URLs separately.
 */
export function ipv4HostRewritten(parsed: URL | null, writtenHost: string | undefined): boolean {
  return parsed !== null && isIPv4(parsed.hostname) && writtenHost !== parsed.hostname;
}

/**
 * Model base URLs accept backslashes as HTTP(S) separators. Normalize only the
 * separators for extraction, not the host spelling we need to compare.
 */
export function baseUrlRewritesIpv4(value: string): boolean {
  const writtenHost = /^https?:/i.test(value)
    ? writtenUrlHost(value.replaceAll("\\", "/"), "no-userinfo")
    : undefined;
  return ipv4HostRewritten(URL.parse(value), writtenHost);
}
