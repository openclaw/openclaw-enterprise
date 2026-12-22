import {
  ConfigurationValidationError,
  hostPatternsMayOverlap,
  isSandboxNetworkPolicyBinaries,
  type DeploymentPolicy,
} from "@openclaw-enterprise/contracts";
import { effectiveSandboxAdditions } from "@openclaw-enterprise/occ";
import { destinationLimits } from "../../compute/kubernetes/sandbox-destinations.ts";
import { isDeepStrictEqual } from "node:util";
import { isIPv4 } from "node:net";
import { asRecord, immutableCopy, sha256Hex } from "@openclaw-enterprise/utils";
import { validateSandboxNetworkGrants } from "@openclaw-enterprise/contracts";
import type { SandboxNetworkGrant, SandboxPolicySnapshot } from "@openclaw-enterprise/contracts";
import type { OpenShellSandboxResponse } from "../../../backends/openshell/gateway-client.ts";

export const AGENT_POLICY_PREFIX = "oce-agent-";
export const OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX = "oce-proxy-credential-";
export const OPEN_SHELL_STAGED_HTTP_RULE_PREFIX = "oce-staged-http-";
export const OPEN_SHELL_EXTRA_RULE_PREFIX = "oce-staged-extra-";
// An ordinary rule ID cannot contain a dot. Keep both address scopes distinct
// when only part of the saved port range has explicit private access.
export const OPEN_SHELL_PUBLIC_SUFFIX = ".public";
export function openShellPublicOnlyRule(name: string): boolean {
  return (
    (name.startsWith(AGENT_POLICY_PREFIX) || name.startsWith(OPEN_SHELL_EXTRA_RULE_PREFIX)) &&
    name.endsWith(OPEN_SHELL_PUBLIC_SUFFIX)
  );
}
export const MANAGED_POLICY_BASELINE = "openclaw.dev/managed-policy-baseline-v1";

const { allowsHost } = destinationLimits([]);
// OpenShell can exempt these backend aliases from its link-local address check.
const hostGatewayAliases = [
  "host.openshell.internal",
  "host.containers.internal",
  "host.docker.internal",
];

export function openShellNetworkHost(host: string): string {
  return host.toLowerCase().replace(/\.$/, "");
}

export function validOpenShellNetworkHost(host: string, allowed = allowsHost): boolean {
  const pattern = openShellNetworkHost(host);
  return (
    (!isIPv4(pattern) || pattern === host) &&
    allowed(pattern) &&
    !hostGatewayAliases.some((alias) => hostPatternsMayOverlap(pattern, alias))
  );
}

/** Unknown native selectors cannot be proved disjoint. */
export function openShellHostMayOverlap(candidate: string, host: string): boolean {
  return hostPatternsMayOverlap(openShellNetworkHost(candidate), openShellNetworkHost(host));
}

/** OpenShell allowances compose, so another route must be provably disjoint. */
export function openShellNetworkRouteMayOverlap(
  policies: unknown,
  target: { readonly host: string; readonly port: number },
  exactRoutes: readonly string[] = [],
  replaceExactHost = false,
): boolean {
  const network = asRecord(policies);
  if (!network) {
    return true;
  }
  for (const [name, value] of Object.entries(network)) {
    if (exactRoutes.includes(name)) {
      continue;
    }
    const rule = asRecord(value);
    if (!rule) {
      return true;
    }
    const endpoints = rule.endpoints;
    if (endpoints === undefined) {
      continue;
    }
    if (!Array.isArray(endpoints)) {
      return true;
    }
    for (const value of endpoints) {
      const endpoint = asRecord(value);
      if (typeof endpoint?.host !== "string") {
        return true;
      }
      if (replaceExactHost && endpoint.host.toLowerCase() === target.host.toLowerCase()) {
        continue;
      }
      const ports =
        Array.isArray(endpoint.ports) && endpoint.ports.length
          ? endpoint.ports
          : typeof endpoint.port === "number" && endpoint.port > 0
            ? [endpoint.port]
            : [target.port];
      if (ports.includes(target.port) && openShellHostMayOverlap(endpoint.host, target.host)) {
        return true;
      }
    }
  }
  return false;
}

export function openShellAgentNetworkRules(
  additions: readonly SandboxNetworkGrant[],
  publicOnlyAdditions?: SandboxPolicySnapshot["publicOnlyAdditions"],
  allowed = allowsHost,
) {
  return openShellEffectiveAgentRules(
    { additions, ...(publicOnlyAdditions && { publicOnlyAdditions }) },
    undefined,
    allowed,
  ).rules;
}

export function openShellEffectiveAgentRules(
  snapshot: Pick<SandboxPolicySnapshot, "additions" | "publicOnlyAdditions">,
  deployment?: DeploymentPolicy,
  allowed = allowsHost,
  reserved?: ReadonlySet<string>,
) {
  validateSandboxNetworkGrants(snapshot.additions);
  const scoped = effectiveSandboxAdditions(snapshot, deployment);
  const counts = new Map<string, number>();
  const replaced = new Set<string>();
  const entries = [];
  for (const grant of scoped) {
    if (!validOpenShellNetworkHost(grant.host, allowed)) {
      throw new Error(
        "OpenShell requires an approved IP address or an unambiguous DNS label pattern.",
      );
    }
    const ports = [
      ...new Set(
        grant.ports.flatMap(({ from, to }) => {
          if (to - from > 1023) {
            throw new Error("OpenShell grants support at most 1024 ports.");
          }
          return Array.from({ length: to - from + 1 }, (_, i) => from + i);
        }),
      ),
    ];
    const total = (counts.get(grant.id) ?? 0) + ports.length;
    if (total > 1024) {
      throw new Error("OpenShell grants support at most 1024 ports.");
    }
    counts.set(grant.id, total);
    const suffix = grant.publicOnly && !grant.host.includes("*") ? OPEN_SHELL_PUBLIC_SUFFIX : "";
    const original = `${AGENT_POLICY_PREFIX}${grant.id}${suffix}`;
    // Only a replaced scope can give its name to a staged HTTP rule.
    // Its sibling can still need the original name on unrelated ports.
    if (grant.narrowed) {
      replaced.add(original);
    }
    if (!ports.length) {
      continue;
    }
    // A live edit can reuse a grant ID that still names a deployed HTTP rule.
    const name =
      grant.narrowed || reserved?.has(original)
        ? `${OPEN_SHELL_EXTRA_RULE_PREFIX}${sha256Hex(original, 12)}${suffix}`
        : original;
    entries.push([name, agentNetworkRule(name, grant.binary, grant.host, ports)] as const);
  }
  const rules = Object.fromEntries(entries);
  if (Object.keys(rules).length !== entries.length) {
    throw new Error("OpenShell network policy names must be unique.");
  }
  return { rules, replaced };
}

// The Gateway requires overlapping endpoints to have identical allowed_ips,
// even for different executables. Exact names and globs have different limits.
export function requireDistinctOpenShellDestinations(
  networks: Readonly<Record<string, unknown>>,
  path: string,
): void {
  type Endpoint = { host: string; ports: number[] };
  const patterns: Endpoint[] = [];
  const exact: Endpoint[] = [];
  for (const [name, rule] of Object.entries(networks)) {
    const endpoints = asRecord(rule)?.endpoints;
    if (Array.isArray(endpoints)) {
      for (const { host, ports } of endpoints as Endpoint[]) {
        (host.includes("*") || openShellPublicOnlyRule(name) ? patterns : exact).push({
          host,
          ports,
        });
      }
    }
  }
  for (const pattern of patterns) {
    if (
      exact.some(
        ({ host, ports }) =>
          hostPatternsMayOverlap(host, pattern.host) &&
          ports.some((port) => pattern.ports.includes(port)),
      )
    ) {
      throw new ConfigurationValidationError([
        {
          path,
          code: "INVALID_VALUE",
          message:
            "OpenShell cannot combine public-only and private access to the same host and port.",
        },
      ]);
    }
  }
}

function agentNetworkRule(name: string, binary: string, host: string, ports: number[]) {
  return {
    name,
    binaries: [{ path: binary }],
    endpoints: [
      {
        host,
        ports,
        tls: "NETWORK_TLS_MODE_SKIP",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      },
    ],
  };
}

/** Only ordinary executable/host/port rules can change outside a deployment. */
export function isAgentNetworkRule(name: string, value: unknown): boolean {
  if (!name.startsWith(AGENT_POLICY_PREFIX) && !name.startsWith(OPEN_SHELL_EXTRA_RULE_PREFIX)) {
    return false;
  }
  const rule = asRecord(value);
  const binary = Array.isArray(rule?.binaries) && asRecord(rule.binaries[0])?.path;
  const endpoint = Array.isArray(rule?.endpoints) ? asRecord(rule.endpoints[0]) : undefined;
  return (
    typeof binary === "string" &&
    typeof endpoint?.host === "string" &&
    Array.isArray(endpoint.ports) &&
    endpoint.ports.length > 0 &&
    sameOpenShellPolicy(value, agentNetworkRule(name, binary, endpoint.host, endpoint.ports))
  );
}

/** Ignore protobuf default values; preserve every non-default field and array element. */
export function canonicalOpenShellPolicy(value: unknown): unknown {
  return canonical(value);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  const record = asRecord(value);
  if (record === undefined) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(record)
      .filter(
        ([key, field]) =>
          // Optional scalar markers name an actual field. Policy map keys remain significant.
          !(key.startsWith("_") && field === key.slice(1) && Object.hasOwn(record, field)) &&
          // grpc-js adds this discriminator to google.protobuf.Value in middleware config.
          !(
            key === "kind" &&
            typeof field === "string" &&
            /^(null|number|string|bool|struct|list)Value$/.test(field) &&
            Object.hasOwn(record, field)
          ) &&
          field !== undefined &&
          field !== null &&
          field !== "" &&
          field !== 0 &&
          // Unset strict_tool_names defaults to true, so explicit false changes enforcement.
          (field !== false || key === "strict_tool_names") &&
          !(Array.isArray(field) && field.length === 0) &&
          !(asRecord(field) !== undefined && Object.keys(field as object).length === 0),
      )
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, field]) => [key, canonical(field)]),
  );
}

export function sameOpenShellPolicy(left: unknown, right: unknown): boolean {
  return isDeepStrictEqual(canonical(left), canonical(right));
}

/** Bind the revision's idle policy, excluding separately admitted Agent grants. */
export function openShellPolicyBaselineDigest(policy: Readonly<Record<string, unknown>>): string {
  const network = asRecord(policy.network_policies) ?? {};
  const baseline = canonical({
    ...policy,
    network_policies: Object.fromEntries(
      Object.entries(network).filter(([name]) => !name.startsWith(AGENT_POLICY_PREFIX)),
    ),
  });
  return sha256Hex(JSON.stringify(baseline));
}

export function matchesManagedPolicyBaseline(
  sandbox: OpenShellSandboxResponse,
  policy: Readonly<Record<string, unknown>>,
): boolean {
  return openShellPolicyBaselineDigest(policy) === sandbox.annotations[MANAGED_POLICY_BASELINE];
}

export function hasAdmittedFailClosedSandboxConfig(
  config: Readonly<Record<string, unknown>> | undefined,
  workspace: string,
): config is Readonly<Record<string, unknown>> {
  return (
    config !== undefined &&
    config.workspace === workspace &&
    config.policy_source === 1 &&
    !config.global_policy_version &&
    config.configuration_admitted === true &&
    !config.configuration_error &&
    config.policy_validation_failure_mode === "fail_closed"
  );
}

/** Revision defaults are native rules. Never apply YAML omission semantics on replay. */
export function requireOpenShellDefaults(
  defaults: SandboxPolicySnapshot["defaults"],
  allowed = allowsHost,
): void {
  if (
    !asRecord(defaults) ||
    Object.entries(defaults).some(([name, value]) => {
      const rule = asRecord(value);
      return (
        !rule ||
        rule.name !== name ||
        name === "workspace-node-enrollment" ||
        "subject" in rule ||
        "binary" in rule ||
        !isSandboxNetworkPolicyBinaries(rule.binaries) ||
        !Array.isArray(rule.endpoints) ||
        rule.endpoints.some((entry) => {
          const endpoint = asRecord(entry);
          return (
            !endpoint ||
            "subject" in endpoint ||
            typeof endpoint.host !== "string" ||
            !validOpenShellNetworkHost(endpoint.host, allowed)
          );
        })
      );
    })
  ) {
    throw new Error("Invalid stored OpenShell network policy defaults.");
  }
}

/** The create-time policy carries static restrictions and generated workspace access. */
export function openShellPolicyCandidate(
  baseline: Readonly<Record<string, unknown>>,
  snapshot: SandboxPolicySnapshot,
) {
  const network = asRecord(baseline.network_policies);
  if (network === undefined) {
    throw new Error("Missing Sandbox baseline policy.");
  }
  const defaults = snapshot.defaults;
  requireOpenShellDefaults(defaults);
  const baseRules = Object.fromEntries(
    Object.entries(network).filter(([name]) => !name.startsWith(AGENT_POLICY_PREFIX)),
  );
  for (const [name, rule] of Object.entries(defaults)) {
    if (!sameOpenShellPolicy(baseRules[name], rule)) {
      throw new Error("Sandbox defaults differ from the admitted revision.");
    }
  }
  return immutableCopy({
    ...baseline,
    network_policies: {
      ...baseRules,
      ...openShellAgentNetworkRules(snapshot.additions, snapshot.publicOnlyAdditions),
    },
  });
}
