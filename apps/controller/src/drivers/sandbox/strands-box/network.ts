import { isIPv4 } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  ANY_EXECUTABLE,
  intersectPorts,
  splitSandboxNetworkAdditions,
  hostPatternsMayOverlap,
  sandboxNetworkPolicyBinaries,
  SandboxNetworkPoliciesSchema,
  type DeploymentRequestMatch,
  type OpenClawConfigurationDocument,
  type SandboxNetworkPolicyRule,
  type AgentRevision,
  validateSandboxNetworkGrants,
} from "@openclaw-enterprise/contracts";
import { Check } from "typebox/value";
import {
  destinationLimits,
  privateCidrs,
  protectedHosts,
} from "../../compute/kubernetes/sandbox-destinations.ts";

export const STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME = "oce-public-git-reads";

export function strandsBoxPublicGitReadRule() {
  return {
    name: STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME,
    binaries: [{ path: ANY_EXECUTABLE }],
    endpoints: [
      {
        host: "github.com",
        ports: [443],
        protocol: "https",
        rules: [
          { method: "GET", path: "/*/*/info/refs" },
          { method: "POST", path: "/*/*/git-upload-pack" },
        ],
      },
    ],
  };
}

export function hasStrandsBoxPublicGitReads(
  defaults: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return isDeepStrictEqual(
    defaults?.[STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME],
    strandsBoxPublicGitReadRule(),
  );
}

export type Destination = Pick<DeploymentRequestMatch, "host" | "ports"> & {
  readonly publicOnly?: boolean;
};

export function overlaps(left: Destination, right: Destination): boolean {
  return (
    hostPatternsMayOverlap(left.host, right.host) &&
    left.ports.some((a) => right.ports.some((b) => a.from <= b.to && b.from <= a.to))
  );
}

export const PUBLIC_GIT = { host: "github.com", ports: [{ from: 443, to: 443 }] };

/** Defaults are the Installation's own grants. Keep the exact normalized rules for recovery. */
export function strandsBoxDefaults(
  rules: readonly SandboxNetworkPolicyRule[],
): OpenClawConfigurationDocument {
  const defaults = Object.fromEntries(
    rules.map((rule) => [rule.name, { ...rule, binaries: sandboxNetworkPolicyBinaries(rule) }]),
  );
  if (Object.keys(defaults).length !== rules.length) {
    throw new Error("Strands Box network policy names must be unique.");
  }
  return defaults;
}

/** Only uncredentialed revisions use the saved additions directly. A managed
 * deployment already contains the narrower requests that OCC approved. */
export function executionGrants(
  revision: Readonly<AgentRevision>,
  excludedCidrs: readonly string[],
): readonly Destination[] {
  const policy = revision.sandboxPolicy;
  if (
    !policy ||
    policy.implementation !== "strands-box" ||
    policy.driverId !== revision.sandboxDriverId
  ) {
    throw new Error("Missing or mismatched Strands Box network policy.");
  }
  const defaults = ordinaryDefaults(policy.defaults, excludedCidrs);
  validateSandboxNetworkGrants(policy.additions);
  if (policy.additions.some((grant) => grant.binary !== ANY_EXECUTABLE)) {
    throw new Error("Strands Box requires whole-Agent network rules.");
  }
  const additions = splitSandboxNetworkAdditions(policy);
  if (!revision.credentialDeployment) {
    return [...defaults, ...additions];
  }
  // Preserve the ceiling's address restriction on each transport range left
  // after OCC removes the exact ports reserved for credentialed requests.
  const ports = new Map<string, Destination["ports"][number][]>();
  for (const request of revision.credentialDeployment.networkAccessPolicy.allowed) {
    if (!request.requestPolicy) {
      const current = ports.get(request.host) ?? [];
      current.push(...request.ports);
      ports.set(request.host, current);
    }
  }
  // Intersect a host at most once per address scope. Combining scopes would
  // let one grant's exact approval widen another grant's public-only ports.
  const groups = new Map<string, Destination>();
  for (const { host, publicOnly, ports } of additions) {
    const key = JSON.stringify([host, publicOnly]);
    const group = groups.get(key) ?? { host, publicOnly, ports: [] };
    group.ports.push(...ports);
    groups.set(key, group);
  }
  const remaining = [...groups.values()].flatMap((grant) => {
    const allowed = intersectPorts(grant.ports, ports.get(grant.host) ?? []);
    return allowed.length ? [{ ...grant, ports: allowed }] : [];
  });
  return [...defaults, ...remaining];
}

/** Read only explicit selectors from snapshots, including the derived Git rule. */
export function ordinaryDefaults(
  defaults: Readonly<OpenClawConfigurationDocument>,
  excludedCidrs: readonly string[] = [],
): DeploymentRequestMatch[] {
  if (!defaults || typeof defaults !== "object" || Array.isArray(defaults)) {
    throw new Error("Missing Strands Box network defaults.");
  }
  const { allowsHost } = destinationLimits(excludedCidrs);
  const grants: DeploymentRequestMatch[] = [];
  for (const [name, rule] of Object.entries(defaults)) {
    if (name === STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME && hasStrandsBoxPublicGitReads(defaults)) {
      continue;
    }
    if (
      !Check(SandboxNetworkPoliciesSchema.items, rule) ||
      rule.name !== name ||
      !rule.binaries ||
      rule.binaries.some(({ path }) => path !== ANY_EXECUTABLE)
    ) {
      throw new Error("Strands Box requires an explicit whole-Agent selector.");
    }
    for (const endpoint of rule.endpoints) {
      if (
        !allowsHost(endpoint.host) ||
        endpoint.protocol !== undefined ||
        endpoint.enforcement !== undefined ||
        endpoint.access !== undefined ||
        endpoint.tls === "skip"
      ) {
        throw new Error("Unsupported Strands Box destination or protocol.");
      }
      grants.push({
        binary: ANY_EXECUTABLE,
        host: endpoint.host,
        ports: endpoint.ports.map((port) => ({ from: port, to: port })),
      });
    }
  }
  return grants;
}

// Dogwood validates ip() only on literals. Box reports canonical dotted decimal
// and compressed lowercase IPv6 strings, so compile ranges to prefix predicates.
function addressPatterns(cidr: string): string[] {
  const [address, bits] = cidr.split("/") as [string, string];
  const prefix = Number(bits);
  if (isIPv4(address)) {
    if (prefix === 32) {
      return [address];
    }
    const octets = address.split(".");
    const full = Math.floor(prefix / 8);
    const base = octets.slice(0, full);
    if (prefix % 8 === 0) {
      return [base.join(".") + ".*"];
    }
    return Array.from({ length: 2 ** (8 - (prefix % 8)) }, (_, index) => {
      const value = [...base, Number(octets[full]) + index].join(".");
      return full === 3 ? value : value + ".*";
    });
  }
  if (prefix === 128) {
    return [address];
  }
  const [head, tail] = address.split("::");
  const first = head ? head.split(":") : [];
  const last = tail ? tail.split(":") : [];
  const groups = [...first, ...Array<string>(8 - first.length - last.length).fill("0"), ...last];
  const full = Math.floor(prefix / 16);
  // For small address sets use complete canonical strings, including IPv6's
  // zero compression. This avoids extending the range up to a whole /112.
  if (prefix >= 120) {
    const firstValue = parseInt(groups[7]!, 16);
    const root = groups.slice(0, 7).join(":");
    return Array.from({ length: 2 ** (128 - prefix) }, (_, index) =>
      new URL(`http://[${root}:${(firstValue + index).toString(16)}]/`).hostname.slice(1, -1),
    );
  }
  const base = groups.slice(0, full);
  const root = base.length ? base.join(":") + ":" : "";
  const patterns: string[] = [];
  // The longest zero run can occur anywhere, including across the network
  // boundary. A later, longer run leaves the earlier groups uncompressed.
  for (const [index, group] of base.entries()) {
    if (
      group === "0" &&
      base[index - 1] !== "0" &&
      (index + 1 === full || base[index + 1] === "0")
    ) {
      const end = base.findIndex((next, position) => position > index && next !== "0");
      const suffix = end < 0 ? "" : base.slice(end).join(":") + ":";
      patterns.push(base.slice(0, index).join(":") + "::" + suffix + "*");
    }
  }
  const partial = prefix % 16;
  if (partial === 0) {
    return [...patterns, root + "*"];
  }
  // Enumerate a partial byte to preserve its exact value, including a leading
  // zero group, instead of treating a /56 as its enclosing network.
  if (partial >= 8 && full < 7 && parseInt(groups[full]!, 16) < 4096) {
    const firstValue = parseInt(groups[full]!, 16);
    if (firstValue === 0) {
      patterns.push(base.join(":") + "::*");
    }
    for (let i = 0; i < 2 ** (16 - partial); i++) {
      patterns.push(root + (firstValue + i).toString(16) + ":*");
    }
    return patterns;
  }
  const digits = Math.ceil(partial / 4);
  const start = parseInt(groups[full]!, 16) >>> (16 - digits * 4);
  // A partial group whose leading zeroes may disappear has no reliable
  // textual prefix. Refuse that enclosing prefix rather than miss an alias.
  if (start === 0) {
    return [...patterns, root + "*"];
  }
  for (let i = 0; i < 2 ** (digits * 4 - partial); i++) {
    patterns.push(root + (start + i).toString(16) + "*");
  }
  return patterns;
}

export function blockedAddressRules(excludedCidrs: readonly string[]): string[] {
  const guards = [
    `@id("protected_hosts")
forbid (principal, action == Box::Action::"net:connect", resource)
when { ${JSON.stringify(protectedHosts)}.contains(context.input.host) };`,
  ];
  const { protectedRanges } = destinationLimits(excludedCidrs);
  for (const [index, cidr] of protectedRanges.entries()) {
    const field = cidr.includes(":") ? "ip6" : "ip4";
    const predicates = addressPatterns(cidr).map(
      (pattern) =>
        `context.input.${field} ${pattern.includes("*") ? "like" : "=="} ${JSON.stringify(pattern)}`,
    );
    // Keep unrelated CIDRs out of one expression and below Dogwood's depth limit.
    for (let offset = 0; offset < predicates.length; offset += 16) {
      guards.push(`@id("protected_${index}_${offset}")
forbid (principal, action == Box::Action::"net:connect", resource)
when { context.input has ${field} && (${predicates.slice(offset, offset + 16).join(" || ")}) };`);
    }
  }
  return guards;
}

// A wildcard never borrows a private pin or an IP grant from another rule.
// The first, pre-resolution decision has neither address field.
export const PUBLIC_ANSWER = (["ip4", "ip6"] as const)
  .map((field) => {
    const predicates = privateCidrs
      .filter((cidr) => cidr.includes(":") === (field === "ip6"))
      .flatMap(addressPatterns)
      .map((pattern) => `context.input.${field} like ${JSON.stringify(pattern)}`);
    return `!(context.input has ${field} && (context.input.${field} == context.input.host || ${predicates.join(" || ")}))`;
  })
  .join(" && ");
