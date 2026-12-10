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
import { networkMatchDetails, SandboxNetworkGrantSchema, validDnsHost } from "./sandbox-policy.ts";
import {
  parseNumberPathTemplate,
  POSITIVE_DECIMAL_SEGMENT,
  validRequestPath,
} from "./request-path.ts";

/**
 * The executable path of a credentialed HTTP route that every process in the Sandbox may use.
 * OpenShell matches this glob against every absolute executable path.
 */
export const ANY_EXECUTABLE = "/**";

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
const route = { host, ports, requestPolicy: Type.Optional(requestSchema) };
const matchSchema = Type.Union([
  Type.Object({ binary, ...route }, strict),
  Type.Object({ subject: Type.Literal("agent"), ...route }, strict),
]);

// Coverage requires an explicit grant to the same principal. Missing executable paths
// cannot establish Agent authority, even when neither side has a path.
function sameSubject(match: DeploymentRequestMatch, limit: DeploymentRequestMatch): boolean {
  if (match.subject === "agent" && limit.subject === "agent") {
    return (
      Object.hasOwn(match, "subject") &&
      Object.hasOwn(limit, "subject") &&
      !("binary" in match) &&
      !("binary" in limit)
    );
  }
  return (
    !("subject" in match) &&
    !("subject" in limit) &&
    typeof match.binary === "string" &&
    match.binary === limit.binary
  );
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

/** A terminal subtree includes its base and descendants; {number} covers a positive decimal segment. */
export function pathCovered(path: string, allowedPath: string): boolean {
  if (!validRequestPath(path, true) || !validRequestPath(allowedPath, true)) {
    return false;
  }
  if (path === allowedPath) {
    return true;
  }
  if (allowedPath.endsWith("/**")) {
    const base = allowedPath.slice(0, -3);
    return path === base || path.startsWith(base + "/");
  }
  const template = parseNumberPathTemplate(allowedPath);
  if (!template || path.endsWith("/**") || path.includes("{number}")) {
    return false;
  }
  const prefix = `${template.before}/`;
  if (!path.startsWith(prefix) || !path.endsWith(template.after)) {
    return false;
  }
  const start = prefix.length;
  const end = path.length - template.after.length;
  return end > start && POSITIVE_DECIMAL_SEGMENT.test(path.slice(start, end));
}

function segmentsMayMatch(left: string, right: string): boolean {
  return (
    left === right ||
    (left === "{number}" && POSITIVE_DECIMAL_SEGMENT.test(right)) ||
    (right === "{number}" && POSITIVE_DECIMAL_SEGMENT.test(left))
  );
}

/** Whether two canonical request path selectors can match any common concrete wire path. */
export function requestPathsOverlap(left: string, right: string): boolean {
  if (!validRequestPath(left, true) || !validRequestPath(right, true)) {
    return false;
  }
  if (pathCovered(left, right) || pathCovered(right, left)) {
    return true;
  }
  const leftTemplate = parseNumberPathTemplate(left);
  const rightTemplate = parseNumberPathTemplate(right);
  if (leftTemplate && rightTemplate) {
    const leftSegments = left.split("/");
    const rightSegments = right.split("/");
    return (
      leftSegments.length === rightSegments.length &&
      leftSegments.every((segment, index) => segmentsMayMatch(segment, rightSegments[index]!))
    );
  }
  const [templatePath, subtreePath] =
    leftTemplate && right.endsWith("/**")
      ? [left, right]
      : rightTemplate && left.endsWith("/**")
        ? [right, left]
        : [undefined, undefined];
  if (templatePath && subtreePath) {
    const base = subtreePath.slice(0, -3);
    if (base === "") {
      return true;
    }
    const templateSegments = templatePath.split("/");
    const baseSegments = base.split("/");
    return (
      templateSegments.length >= baseSegments.length &&
      baseSegments.every((segment, index) => segmentsMayMatch(templateSegments[index]!, segment))
    );
  }
  return false;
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
  const allowedPorts = allowed
    .filter(
      (limit) =>
        sameSubject(match, limit) &&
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
  if (!requestPathsOverlap(a.path, b.path)) {
    return true;
  }
  // The contract distinguishes HTTP from MCP operations. Different selectors on the
  // same endpoint do not establish that the enforcing Driver can separate the requests.
  return (
    (a.type === "http" && b.type === "http" && a.method !== b.method) ||
    (a.type === "mcp" && b.type === "mcp" && !sameRequest(a, b))
  );
}

export function conflictingAllowances(
  a: DeploymentRequestMatch,
  b: DeploymentRequestMatch,
): boolean {
  // Same-kind allowances retain their own ports and requests. Mixing selector kinds on
  // the same traffic can leave an HTTP or MCP restriction unenforced.
  return (
    sameSubject(a, b) &&
    a.requestPolicy?.type !== b.requestPolicy?.type &&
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
  // An Agent includes every executable. Refuse even disjoint routes with mixed
  // subjects until the selected pair can qualify that combination.
  if (matches.some((rule) => rule.subject !== matches[0]?.subject)) {
    return [
      {
        path: pointer,
        code: "INVALID_VALUE",
        message: "Agent and executable grants cannot be combined.",
      },
    ];
  }
  matches.forEach((grant, index) => {
    if (matches.slice(0, index).some((other) => conflictingAllowances(grant, other))) {
      details.push({
        path: `${pointer}/${index}`,
        code: "INVALID_VALUE",
        message: "Overlapping allowances would weaken a request restriction.",
      });
    }
  });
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
            sameSubject(rule, other) &&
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

export function intersectPorts(a: PortRanges, b: PortRanges): PortRanges {
  return a.flatMap((x) =>
    b.flatMap((y) => {
      const from = Math.max(x.from, y.from);
      const to = Math.min(x.to, y.to);
      return from <= to ? [{ from, to }] : [];
    }),
  );
}
