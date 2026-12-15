import { isIPv4 } from "node:net";
import ipaddr from "ipaddr.js";
import { destinationLimits } from "../../compute/kubernetes/sandbox-destinations.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";
import { openShellPublicOnlyRule, validOpenShellNetworkHost } from "./policy.ts";

// The IETF reserves ::/8 and 100::/8, including mapped IPv4 aliases,
// NAT64 and discard addresses. Excluding the two blocks together avoids
// hundreds of redundant prefixes on every inspected endpoint.
function blockedRanges(ranges: readonly string[]) {
  return [...ranges, "::/7"].map((range) => ipaddr.parseCIDR(range));
}

// OpenShell accepts positive CIDRs only. Split a prefix only when an exclusion
// falls inside it, keeping every other address available across DNS changes.
function complement(exclusions: readonly string[]): readonly string[] {
  const allowed: string[] = [];
  const ranges = blockedRanges(exclusions);
  function visit(bytes: number[], prefix: number, candidates: typeof ranges) {
    const network = ipaddr.fromByteArray(bytes);
    const overlaps = candidates.filter(([address]) => address.match(network, prefix));
    if (overlaps.some(([, bits]) => bits === prefix)) {
      return;
    }
    if (!overlaps.length) {
      allowed.push(`${network.toString()}/${prefix}`);
      return;
    }
    const upper = [...bytes];
    const octet = Math.floor(prefix / 8);
    upper[octet] = upper[octet]! | (128 >> (prefix % 8));
    visit(bytes, prefix + 1, overlaps);
    visit(upper, prefix + 1, overlaps);
  }
  for (const width of [4, 16]) {
    visit(
      Array<number>(width).fill(0),
      0,
      ranges.filter(([address]) => address.toByteArray().length === width),
    );
  }
  if (!allowed.length) {
    // An empty allowed_ips array disables the native address check.
    throw new OpenShellSandboxConfigurationFailure("No OpenShell destination addresses remain.");
  }
  return Object.freeze(allowed);
}

// The active cluster inventory may differ from the one that generated the
// retained policy. These exclusions apply to every Installation.
const permanent = destinationLimits([]);
const alwaysBlocked = blockedRanges(permanent.protectedRanges);
const nonPublic = blockedRanges(permanent.publicExclusions);

function validRetainedRanges(ranges: readonly string[], publicOnly: boolean): boolean {
  const excluded = publicOnly ? nonPublic : alwaysBlocked;
  return (
    ranges.length > 0 &&
    ranges.every((cidr) => {
      const [address, prefix] = ipaddr.parseCIDR(cidr);
      return (
        cidr === `${address.toString()}/${prefix}` &&
        !excluded.some(
          ([blocked, bits]) =>
            address.kind() === blocked.kind() && address.match(blocked, Math.min(bits, prefix)),
        )
      );
    })
  );
}

/** Supervised network connections use trusted DNS and validate all answers before dialing. */
export function openShellEndpointAddresses(excludedCidrs: readonly string[]) {
  const limits = destinationLimits(excludedCidrs);
  const exact = complement(limits.protectedRanges);
  const wildcard = complement(limits.publicExclusions);
  return (host: string, ruleName = "", withdrawing?: readonly string[]): readonly string[] => {
    if (!validOpenShellNetworkHost(host, withdrawing ? permanent.allowsHost : limits.allowsHost)) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell cannot allow this network destination.",
      );
    }
    if (isIPv4(host)) {
      return [host];
    }
    const publicOnly = host.includes("*") || openShellPublicOnlyRule(ruleName);
    if (withdrawing) {
      if (!validRetainedRanges(withdrawing, publicOnly)) {
        throw new OpenShellSandboxConfigurationFailure("Unsafe retained OpenShell addresses.");
      }
      return withdrawing;
    }
    return publicOnly ? wildcard : exact;
  };
}
