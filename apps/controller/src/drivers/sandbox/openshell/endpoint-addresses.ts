import { isIPv4 } from "node:net";
import ipaddr from "ipaddr.js";
import { destinationLimits } from "../../compute/kubernetes/sandbox-destinations.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";
import { openShellPublicOnlyRule, validOpenShellNetworkHost } from "./policy.ts";

// OpenShell accepts positive CIDRs only. Split a prefix only when an exclusion
// falls inside it, keeping every other address available across DNS changes.
function complement(exclusions: readonly string[]): readonly string[] {
  const allowed: string[] = [];
  // Never admit a mapped IPv6 alias of an excluded IPv4 address.
  const ranges = [...exclusions, "::ffff:0:0/96"].map((cidr) => ipaddr.parseCIDR(cidr));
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

/** Supervised network connections use trusted DNS and validate all answers before dialing. */
export function openShellEndpointAddresses(excludedCidrs: readonly string[]) {
  const limits = destinationLimits(excludedCidrs);
  const exact = complement(limits.protectedRanges);
  const wildcard = complement(limits.publicExclusions);
  return (host: string, ruleName = ""): readonly string[] => {
    if (!validOpenShellNetworkHost(host, limits.allowsHost)) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell cannot allow this network destination.",
      );
    }
    if (isIPv4(host)) {
      return [host];
    }
    return host.includes("*") || openShellPublicOnlyRule(ruleName) ? wildcard : exact;
  };
}
