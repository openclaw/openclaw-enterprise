import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ConnectionEndpoint, StaticKeyDestination } from "./connection-templates.ts";
import type { ErrorDetail } from "./api/common.ts";
import type {
  CredentialInjectionRule,
  CredentialInjectionPolicy,
  DeploymentCredentialBinding,
  DeploymentRequestMatch,
  DeploymentRequestPolicy,
} from "./credential-deployment.ts";
import { networkMatchDetails, SandboxNetworkGrantSchema, validDnsHost } from "./sandbox-policy.ts";
import {
  validRequestPath,
  numberedRequestPath,
  compiledPathCovered,
  compiledPathsOverlap,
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

export function hostCovered(host: string, ceiling: string): boolean {
  if (host === ceiling) {
    return true;
  }
  if (!ceiling.startsWith("*.") || host.startsWith("*.")) {
    return false;
  }
  const suffix = ceiling.slice(1);
  const label = host.slice(0, -suffix.length);
  return host.endsWith(suffix) && label.length > 0 && !label.includes(".");
}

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
    return policy.method === allowed.method && compiledPathCovered(policy.path, allowed.path);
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
    (hostCovered(a.host, b.host) || hostCovered(b.host, a.host)) &&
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
  if (!compiledPathsOverlap(a.path, b.path)) {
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
    const numberId = Number(policy?.path.split("/")[2]);
    if (
      policy &&
      !validRequestPath(policy.path, policy.type === "http") &&
      !(
        rule.subject === "agent" &&
        policy.type === "http" &&
        policy.method === "GET" &&
        rule.host === "api.github.com" &&
        rule.ports.length === 1 &&
        rule.ports[0]?.from === 443 &&
        rule.ports[0]?.to === 443 &&
        /^\/repositories\/[1-9][0-9]{0,15}\/actions\/(?:runs\/\{number\}\/jobs|jobs\/\{number\}\/logs)$/u.test(
          policy.path,
        ) &&
        Number.isSafeInteger(numberId) &&
        numberedRequestPath(policy.path)
      )
    ) {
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
  // An Agent rule also covers every executable. A literal request can coexist
  // only on a separate destination or path, even when methods differ. The
  // selected Drivers must still qualify the complete policy before use.
  const binaries = matches.filter((rule) => rule.subject !== "agent");
  if (
    binaries.length &&
    matches.some((rule) => {
      if (rule.subject !== "agent") {
        return false;
      }
      const request = rule.requestPolicy;
      const numeric = request?.path.match(/^\/repositories\/([1-9][0-9]{0,15})\/(.+)$/u);
      const operation = numeric?.[2];
      const api =
        rule.host === "api.github.com" &&
        numeric !== undefined &&
        numeric !== null &&
        Number.isSafeInteger(Number(numeric[1])) &&
        ((request?.method === "POST" && operation === "issues") ||
          (request?.method === "GET" &&
            (operation === "actions/runs" ||
              operation === "actions/runs/{number}/jobs" ||
              operation === "actions/jobs/{number}/logs")));
      if (
        request?.type !== "http" ||
        rule.ports.length !== 1 ||
        rule.ports[0]?.from !== 443 ||
        rule.ports[0]?.to !== 443 ||
        (!api && !actionStorageShape(rule))
      ) {
        return true;
      }
      return binaries.some(
        (other) =>
          destinationsOverlap(rule, other) &&
          (!other.requestPolicy || compiledPathsOverlap(request.path, other.requestPolicy.path)),
      );
    })
  ) {
    return [
      {
        path: pointer,
        code: "INVALID_VALUE",
        message: "Agent and executable grants require separate, non-overlapping routes.",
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

// Only the repository binding can introduce Agent-wide rules alongside
// executable grants. The selected Driver must qualify the exact route too.
function actionStorageShape(r: DeploymentRequestMatch): boolean {
  return (
    r.subject === "agent" &&
    r.requestPolicy?.type === "http" &&
    r.requestPolicy.method === "GET" &&
    r.requestPolicy.path === "/**" &&
    (r.host === "results-receiver.actions.githubusercontent.com" ||
      /^productionresultssa(?:[0-9]|1[0-9]|[34][0-9]|1[0-9][0-9])\.blob\.core\.windows\.net$/.test(
        r.host,
      )) &&
    r.ports.length === 1 &&
    r.ports[0]?.from === 443 &&
    r.ports[0]?.to === 443
  );
}
export function mixedSubjectsBoundToRepository(policy: {
  readonly networkAccessPolicy: { readonly allowed: readonly DeploymentRequestMatch[] };
  readonly bindings: readonly DeploymentCredentialBinding[];
  readonly injectionPolicies: readonly CredentialInjectionPolicy[];
}): boolean {
  const rules = policy.networkAccessPolicy.allowed;
  if (
    !rules.some((rule) => rule.binary !== undefined) ||
    !rules.some((rule) => rule.subject === "agent")
  ) {
    return true;
  }
  const repository = policy.bindings.filter((binding) => binding.consumer.kind === "repository");
  if (repository.length !== 1) {
    return false;
  }
  const covered = new Set<DeploymentRequestMatch>();
  for (const injection of policy.injectionPolicies) {
    for (const rule of injection.allowedRequests) {
      if (rule.subject !== "agent") {
        continue;
      }
      if (
        injection.bindingRef !== repository[0]!.bindingRef ||
        credentialHeader(rule.presentation) !== "authorization"
      ) {
        return false;
      }
      const request = injectionRequestMatch(rule);
      for (const network of rules) {
        if (requestCovered(request, [network]) && requestCovered(network, [request])) {
          covered.add(network);
        }
      }
    }
  }
  const hasLogs = [...covered].some((r) =>
    r.requestPolicy?.path.endsWith("/actions/jobs/{number}/logs"),
  );
  return rules.every(
    (rule) =>
      rule.subject !== "agent" || covered.has(rule) || (hasLogs && actionStorageShape(rule)),
  );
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
