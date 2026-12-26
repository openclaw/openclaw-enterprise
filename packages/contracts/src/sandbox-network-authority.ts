import { isIP } from "node:net";
import { Type } from "typebox";
import { Check } from "typebox/value";
import {
  createSandboxNetworkGrantChecker,
  MAX_SANDBOX_POLICY_PORT_RANGES,
  mergedPortRanges,
  SandboxNetworkGrantSchema,
  type PublicOnlyAddition,
  type SandboxNetworkGrant,
} from "./sandbox-policy.ts";

type Ports = PublicOnlyAddition["ports"];

interface NetworkAdditions {
  readonly additions: readonly SandboxNetworkGrant[];
  readonly publicOnlyAdditions?: readonly PublicOnlyAddition[] | undefined;
}

export interface ScopedSandboxNetworkGrant extends SandboxNetworkGrant {
  readonly publicOnly: boolean;
}

export class SandboxNetworkRangeLimitError extends Error {
  constructor() {
    super(
      `The policy exceeds ${MAX_SANDBOX_POLICY_PORT_RANGES} public-only port ranges. Combine duplicate additions or reduce the number of disjoint ports.`,
    );
    this.name = "SandboxNetworkRangeLimitError";
  }
}

/** Both inputs are sorted, disjoint, inclusive ranges. */
function subtract(
  ports: Ports,
  remove: Ports,
  remaining = MAX_SANDBOX_POLICY_PORT_RANGES,
): SandboxNetworkGrant["ports"] {
  const result: SandboxNetworkGrant["ports"] = [];
  const append = (from: number, to: number) => {
    if (result.length >= remaining) {
      throw new SandboxNetworkRangeLimitError();
    }
    result.push({ from, to });
  };
  let index = 0;
  for (const { from, to } of ports) {
    // Skip irrelevant exact exceptions without scanning them for every addition.
    let high = remove.length;
    while (index < high) {
      const mid = Math.floor((index + high) / 2);
      if (remove[mid]!.to < from) {
        index = mid + 1;
      } else {
        high = mid;
      }
    }
    let next = from;
    while (index < remove.length) {
      const range = remove[index]!;
      if (range.from > to) {
        break;
      }
      if (range.from > next) {
        append(next, range.from - 1);
      }
      next = Math.max(next, range.to + 1);
      if (range.to >= to) {
        break;
      }
      index++;
    }
    if (next <= to) {
      append(next, to);
    }
  }
  return result;
}

function exactName(host: string): boolean {
  return !host.includes("*") && !isIP(host);
}

/** After full ceiling coverage, only exact host and executable entries permit private DNS. */
export function derivePublicOnlyAdditions(
  additions: readonly SandboxNetworkGrant[],
  ceiling: readonly SandboxNetworkGrant[],
): readonly PublicOnlyAddition[] | undefined {
  if (!additions.length || !ceiling.some(({ host }) => host.includes("*"))) {
    return undefined;
  }
  const key = ({ binary, host }: SandboxNetworkGrant) => JSON.stringify([binary, host]);
  const exact = new Map<string, SandboxNetworkGrant["ports"]>();
  for (const limit of ceiling) {
    if (exactName(limit.host)) {
      const id = key(limit);
      const ranges = exact.get(id) ?? [];
      ranges.push(...limit.ports);
      exact.set(id, ranges);
    }
  }
  for (const [id, ports] of exact) {
    exact.set(id, mergedPortRanges(ports));
  }
  const restrictions: PublicOnlyAddition[] = [];
  // One exact exception can split many differently named grants. Bound the
  // combined output by the input policy's total range budget, before allocation.
  let remaining = MAX_SANDBOX_POLICY_PORT_RANGES;
  for (const addition of additions) {
    if (!exactName(addition.host)) {
      continue;
    }
    const ports = subtract(
      mergedPortRanges(addition.ports),
      exact.get(key(addition)) ?? [],
      remaining,
    );
    remaining -= ports.length;
    if (ports.length) {
      restrictions.push({ id: addition.id, ports });
    }
  }
  return restrictions.length ? restrictions : undefined;
}

const publicOnlyEntry = Type.Object(
  {
    id: SandboxNetworkGrantSchema.properties.id,
    ports: Type.Array(SandboxNetworkGrantSchema.properties.ports.items, { minItems: 1 }),
  },
  { additionalProperties: false },
);

/** The restriction may only narrow ports on a named, already validated addition. */
export function validatePublicOnlyAdditions({
  additions,
  publicOnlyAdditions,
}: NetworkAdditions): void {
  if (publicOnlyAdditions === undefined) {
    return;
  }
  if (
    !Array.isArray(publicOnlyAdditions) ||
    !publicOnlyAdditions.length ||
    publicOnlyAdditions.length > additions.length
  ) {
    throw new Error("Invalid public-only Sandbox network restrictions.");
  }
  const remaining = new Map(additions.map((grant) => [grant.id, grant]));
  let budget = MAX_SANDBOX_POLICY_PORT_RANGES;
  for (const entry of publicOnlyAdditions) {
    if (Array.isArray(entry?.ports) && entry.ports.length > budget) {
      throw new SandboxNetworkRangeLimitError();
    }
    if (!Check(publicOnlyEntry, entry)) {
      throw new Error("Invalid public-only Sandbox network restrictions.");
    }
    const { id, ports } = entry;
    budget -= ports.length;
    const grant = remaining.get(id);
    if (
      !grant ||
      !exactName(grant.host) ||
      ports.some(
        ({ from, to }, index) => from > to || (index > 0 && ports[index - 1]!.to + 1 >= from),
      ) ||
      subtract(ports, mergedPortRanges(grant.ports)).length
    ) {
      throw new Error("Invalid public-only Sandbox network restrictions.");
    }
    remaining.delete(id);
  }
}

/** Each part keeps its original grant ID. The snapshot and saved additions stay unchanged. */
export function splitSandboxNetworkAdditions(
  snapshot: NetworkAdditions,
): ScopedSandboxNetworkGrant[] {
  validatePublicOnlyAdditions(snapshot);
  const limits = new Map(snapshot.publicOnlyAdditions?.map(({ id, ports }) => [id, ports]));
  const grants: ScopedSandboxNetworkGrant[] = [];
  for (const grant of snapshot.additions) {
    const restricted = limits.get(grant.id);
    if (!restricted) {
      grants.push({ ...grant, publicOnly: grant.host.includes("*") });
      continue;
    }
    const exact = subtract(mergedPortRanges(grant.ports), restricted);
    if (exact.length) {
      grants.push({ ...grant, ports: exact, publicOnly: false });
    }
    grants.push({ ...grant, ports: restricted.map((range) => ({ ...range })), publicOnly: true });
  }
  return grants;
}

/** A broader ceiling never changes a frozen grant. A narrower one must still cover each part. */
export function sandboxNetworkAuthorityRetained(
  snapshot: NetworkAdditions,
  ceiling: readonly SandboxNetworkGrant[],
): boolean {
  const grants = splitSandboxNetworkAdditions(snapshot);
  if (!grants.length) {
    return true;
  }
  const exact = ceiling.filter(({ host }) => !host.includes("*"));
  const allowsPrivate = createSandboxNetworkGrantChecker(exact);
  const allowsPublic =
    exact.length === ceiling.length ? allowsPrivate : createSandboxNetworkGrantChecker(ceiling);
  return grants.every((grant) => (grant.publicOnly ? allowsPublic(grant) : allowsPrivate(grant)));
}
