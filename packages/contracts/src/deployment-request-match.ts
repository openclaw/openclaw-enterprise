import { hostPatternCovered, hostPatternsMayOverlap } from "./host-pattern.ts";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ConnectionEndpoint, StaticKeyDestination } from "./connection-templates.ts";
import type { ErrorDetail } from "./api/common.ts";
import type {
  CredentialInjectionRule,
  DeploymentRequestMatch,
  DeploymentRequestPolicy,
} from "./credential-deployment.ts";
import {
  ANY_EXECUTABLE,
  hasExecutableSelector,
  mergedPortRanges,
  networkMatchDetails,
  SandboxNetworkGrantSchema,
  validDnsHost,
} from "./sandbox-policy.ts";
import { validRequestPath } from "./request-path.ts";

type Destination = Pick<DeploymentRequestMatch, "host" | "ports">;
type PortRanges = DeploymentRequestMatch["ports"];

const strict = { additionalProperties: false } as const;
const literal = Type.String({ minLength: 1, pattern: "^[^\\s\\x00-\\x1f\\x7f*?]+$" });
const requestSchema = Type.Union([
  Type.Object(
    {
      type: Type.Literal("http"),
      path: Type.String(),
      method: Type.String({ pattern: "^[A-Za-z0-9!#$%&'\\+.^_`|~-]+$" }),
    },
    strict,
  ),
  Type.Object(
    {
      type: Type.Literal("mcp"),
      path: Type.String(),
      method: literal,
      toolName: Type.Optional(literal),
    },
    strict,
  ),
]);

const { binary, host, ports } = SandboxNetworkGrantSchema.properties;
const matchSchema = Type.Object(
  { binary, host, ports, requestPolicy: Type.Optional(requestSchema) },
  strict,
);

/** A whole-Agent rule can reach an executable-specific route on the same destination. */
export function executablesOverlap(left: string, right: string): boolean {
  return left === right || left === ANY_EXECUTABLE || right === ANY_EXECUTABLE;
}

export const hostCovered = hostPatternCovered;

export function portsCovered(ports: PortRanges, allowed: PortRanges): boolean {
  if (!ports.length || ports.some(({ from, to }) => from > to)) {
    return false;
  }
  const ranges = [...allowed].sort((a, b) => a.from - b.from);
  return ports.every(({ from, to }) => {
    let next = from;
    for (const range of ranges) {
      if (range.from > next) {
        break;
      }
      next = Math.max(next, range.to + 1);
      if (next > to) {
        return true;
      }
    }
    return false;
  });
}

/** A terminal subtree includes its base and descendants separated by a slash. */
export function pathCovered(path: string, allowedPath: string): boolean {
  if (!validRequestPath(path, true) || !validRequestPath(allowedPath, true)) {
    return false;
  }
  if (path === allowedPath) {
    return true;
  }
  if (!allowedPath.endsWith("/**")) {
    return false;
  }
  const base = allowedPath.slice(0, -3);
  return path === base || path.startsWith(base + "/");
}

function sameRequest(a?: DeploymentRequestPolicy, b?: DeploymentRequestPolicy): boolean {
  return (
    a?.type === b?.type &&
    a?.method === b?.method &&
    a?.path === b?.path &&
    (a?.type !== "mcp" || (b?.type === "mcp" && a.toolName === b.toolName))
  );
}

export function requestPolicyCovered(
  policy?: DeploymentRequestPolicy,
  allowed?: DeploymentRequestPolicy,
): boolean {
  if (allowed === undefined) {
    return true;
  }
  if (allowed.type === "http" && policy?.type === "http") {
    return policy.method === allowed.method && pathCovered(policy.path, allowed.path);
  }
  return sameRequest(policy, allowed);
}

export function requestCovered(
  match: DeploymentRequestMatch,
  allowed: readonly DeploymentRequestMatch[],
): boolean {
  if (!hasExecutableSelector(match)) {
    return false;
  }
  const allowedPorts = allowed
    .filter(
      (limit) =>
        match.binary === limit.binary &&
        hasExecutableSelector(limit) &&
        hostCovered(match.host, limit.host) &&
        requestPolicyCovered(match.requestPolicy, limit.requestPolicy),
    )
    .flatMap((limit) => limit.ports);
  return portsCovered(match.ports, allowedPorts);
}

/** Narrow reviewed consumer requests to the exact destinations authorized for its Source. */
export function intersectCredentialRequests(
  reviewed: readonly DeploymentRequestMatch[],
  destinations: readonly (ConnectionEndpoint | StaticKeyDestination)[],
): DeploymentRequestMatch[] {
  const matches: DeploymentRequestMatch[] = [];
  for (const rule of reviewed) {
    for (const destination of destinations) {
      const { host, port, path } = destination;
      if (
        "method" in destination &&
        (rule.requestPolicy?.type !== "http" || rule.requestPolicy.method !== destination.method)
      ) {
        continue;
      }
      if (
        "methods" in destination &&
        destination.methods !== undefined &&
        (rule.requestPolicy?.type !== "http" ||
          !destination.methods.some((method) => method === rule.requestPolicy?.method))
      ) {
        continue;
      }
      const ports = [{ from: port, to: port }];
      if (
        !validDnsHost(host) ||
        !hostCovered(host, rule.host) ||
        !Number.isInteger(port) ||
        !portsCovered(ports, rule.ports)
      ) {
        continue;
      }
      let policy = rule.requestPolicy;
      if (!pathCovered(policy?.path ?? "/**", path)) {
        if (policy?.type !== "http" || !pathCovered(path, policy.path)) {
          continue;
        }
        policy = { ...policy, path };
      }
      const match = { ...rule, host, ports, ...(policy && { requestPolicy: policy }) };
      if (!requestCovered(match, matches)) {
        matches.push(match);
      }
    }
  }
  return matches;
}

function destinationsOverlap(a: Destination, b: Destination): boolean {
  return (
    hostPatternsMayOverlap(a.host, b.host) &&
    a.ports.some((x) => b.ports.some((y) => x.from <= y.to && y.from <= x.to))
  );
}

export function disjointRequests(
  a?: DeploymentRequestPolicy,
  b?: DeploymentRequestPolicy,
): boolean {
  if (!a || !b) {
    return false;
  }
  if (!pathCovered(a.path, b.path) && !pathCovered(b.path, a.path)) {
    return true;
  }
  // The contract distinguishes HTTP from MCP operations. Different selectors on the
  // same endpoint do not establish that the enforcing Driver can separate the requests.
  return (
    (a.type === "http" && b.type === "http" && a.method !== b.method) ||
    (a.type === "mcp" && b.type === "mcp" && !sameRequest(a, b))
  );
}

function conflictingAllowances(a: DeploymentRequestMatch, b: DeploymentRequestMatch): boolean {
  return (
    executablesOverlap(a.binary, b.binary) &&
    destinationsOverlap(a, b) &&
    !disjointRequests(a.requestPolicy, b.requestPolicy)
  );
}

export function validateMatches(
  matches: readonly DeploymentRequestMatch[],
  pointer: string,
): ErrorDetail[] {
  const details: ErrorDetail[] = [];
  matches.forEach((rule, index) => {
    const path = `${pointer}/${index}`;
    if (!Check(matchSchema, rule)) {
      details.push({
        path,
        code: "INVALID_VALUE",
        message: "Use a complete, supported request match.",
      });
      return;
    }
    details.push(...networkMatchDetails(rule, path));
    const policy = rule.requestPolicy;
    if (policy && !validRequestPath(policy.path, policy.type === "http")) {
      details.push({
        path,
        code: "INVALID_VALUE",
        message: "Use a canonical request path. Only HTTP paths can end in a subtree wildcard.",
      });
    }
    if (
      policy?.type === "mcp" &&
      (policy.method === "tools/call") !== (policy.toolName !== undefined)
    ) {
      details.push({
        path,
        code: "INVALID_VALUE",
        message: "Specify an exact tool name for tools/call only.",
      });
    }
  });
  if (details.length) {
    return details;
  }
  // Thousands of ordinary additions can coexist with a few restricted requests.
  // Same-kind allowances compose, so compare only across kinds.
  const groups = new Map<DeploymentRequestPolicy["type"] | undefined, DeploymentRequestMatch[]>();
  for (const [index, grant] of matches.entries()) {
    const kind = grant.requestPolicy?.type;
    for (const [previousKind, previous] of groups) {
      if (kind !== previousKind && previous.some((other) => conflictingAllowances(grant, other))) {
        details.push({
          path: `${pointer}/${index}`,
          code: "INVALID_VALUE",
          message: "Overlapping allowances would weaken a request restriction.",
        });
        break;
      }
    }
    const group = groups.get(kind) ?? [];
    group.push(grant);
    groups.set(kind, group);
  }
  return details;
}

const presentationSchema = Type.Object(
  {
    // RFC 9110 field-name is a nonempty ASCII token.
    header: Type.String({ pattern: "^[A-Za-z0-9!#$%&'*+.^_`|~-]+$" }),
  },
  strict,
);

export function credentialHeader(presentation: unknown): string | undefined {
  return Check(presentationSchema, presentation) ? presentation.header.toLowerCase() : undefined;
}

/** Network grants contain no authority to inject a credential. */
export function injectionRequestMatch({
  presentation: _presentation,
  ...request
}: CredentialInjectionRule): DeploymentRequestMatch {
  return request;
}

export function validateInjectionRules(
  rules: readonly CredentialInjectionRule[],
  pointer: string,
): ErrorDetail[] {
  const headers: string[] = [];
  for (const [index, rule] of rules.entries()) {
    const header = credentialHeader(rule?.presentation);
    if (!header) {
      return [
        {
          path: `${pointer}/${index}/presentation`,
          code: "INVALID_VALUE",
          message: "Specify one valid HTTP header for credential substitution.",
        },
      ];
    }
    headers.push(header);
  }
  const details = validateMatches(rules.map(injectionRequestMatch), pointer);
  if (details.length || new Set(headers).size < 2) {
    return details;
  }
  for (const [index, rule] of rules.entries()) {
    if (
      rules
        .slice(0, index)
        .some(
          (other, i) =>
            headers[i] !== headers[index] &&
            executablesOverlap(rule.binary, other.binary) &&
            destinationsOverlap(rule, other) &&
            !disjointRequests(rule.requestPolicy, other.requestPolicy),
        )
    ) {
      return [
        {
          path: `${pointer}/${index}`,
          code: "INVALID_VALUE",
          message: "Overlapping requests for one binding must use the same credential header.",
        },
      ];
    }
  }
  return [];
}

export function intersectPorts(
  a: readonly PortRanges[number][],
  b: readonly PortRanges[number][],
): PortRanges {
  if (!a.length || !b.length) {
    return [];
  }
  // Intersect the unions once. Pairwise expansion multiplies duplicate rules.
  const left = mergedPortRanges(a);
  const right = mergedPortRanges(b);
  const result: PortRanges = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const x = left[i]!;
    const y = right[j]!;
    const from = Math.max(x.from, y.from);
    const to = Math.min(x.to, y.to);
    if (from <= to) {
      result.push({ from, to });
    }
    if (x.to <= y.to) {
      i++;
    }
    if (y.to <= x.to) {
      j++;
    }
  }
  return result;
}
