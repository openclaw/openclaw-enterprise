import { BlockList, isIP, isIPv4 } from "node:net";
import { isLabelGlob } from "@openclaw-enterprise/contracts";
import { CHANNEL_EGRESS_EXCLUDED_IPV4_CIDRS } from "./channel-proxy-address.ts";

export const privateCidrs: readonly string[] = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "fc00::/7",
];
export const protectedHosts: readonly string[] = [
  "localhost",
  "host.box.internal",
  "metadata.google.internal",
  "metadata.azure.internal",
];
const protectedCidrs = [
  ...CHANNEL_EGRESS_EXCLUDED_IPV4_CIDRS.filter((range) => !privateCidrs.includes(range)),
  "168.63.129.16/32",
  "::/128",
  "::1/128",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001:db8::/32",
  "fd00:ec2::254/128",
  "fe80::/10",
  "ff00::/8",
];

function ranges(cidrs: readonly string[]) {
  const block = new BlockList();
  for (const cidr of cidrs) {
    const [network, prefix] = cidr.split("/");
    block.addSubnet(network!, Number(prefix), isIPv4(network!) ? "ipv4" : "ipv6");
  }
  return (address: string) => block.check(address, isIPv4(address) ? "ipv4" : "ipv6");
}

export const isPrivateAddress = ranges(privateCidrs);

export function destinationLimits(excludedCidrs: readonly string[]) {
  const protectedRanges = [...new Set([...protectedCidrs, ...excludedCidrs])];
  const publicExclusions = [...new Set([...protectedRanges, ...privateCidrs])];
  const blocked = ranges(protectedRanges);
  return {
    blocked,
    publicExclusions,
    protectedRanges,
    allowsHost: (host: string) =>
      isLabelGlob(host) &&
      !protectedHosts.includes(host) &&
      (!isIP(host) || !blocked(host)) &&
      // Do not let a hostname pattern match a literal or numeric alias. A final,
      // fixed DNS label such as "de" is already known to be non-numeric.
      (!host.split(".").at(-1)!.includes("*") ||
        host.split(".").length > 4 ||
        /[^0-9a-fx.*]/u.test(host)),
  };
}
