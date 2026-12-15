import { isIPv4 } from "node:net";

// URL parsing strips only C0 controls and spaces (U+0000 to U+0020) from the ends.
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

/** Extract the raw host from an absolute URL that can contain user info. */
export function writtenUrlHost(raw: string): string | undefined {
  return /^[a-z][a-z\d+.-]*:\/\/(?:[^/?#@]*@)?([^/?#:]+)/i.exec(raw)?.[1];
}

/**
 * Node serializes IPv4 as four decimal octets. A different spelling can select a
 * different destination: for example, 10.0.0.010 becomes 10.0.0.8 (octal).
 * Callers own the input syntax and report invalid URLs separately.
 */
export function ipv4HostRewritten(parsed: URL | null, writtenHost: string | undefined): boolean {
  return parsed !== null && isIPv4(parsed.hostname) && writtenHost !== parsed.hostname;
}

/** For HTTP(S) base URLs checked for user info, with slash or backslash separators. */
export function baseUrlRewritesIpv4(value: string): boolean {
  const writtenHost = /^https?:[/\\]{2}([^/?#:\\]+)/i.exec(value)?.[1];
  return ipv4HostRewritten(URL.parse(value), writtenHost);
}
