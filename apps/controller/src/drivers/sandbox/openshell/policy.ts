import { isLabelGlob, hostPatternsMayOverlap } from "@openclaw-enterprise/contracts";
import { isDeepStrictEqual } from "node:util";
import { asRecord, immutableCopy, numericLastLabel, sha256Hex } from "@openclaw-enterprise/utils";
import { validateSandboxNetworkGrants } from "@openclaw-enterprise/contracts";
import type { SandboxNetworkGrant, SandboxPolicySnapshot } from "@openclaw-enterprise/contracts";
import type { OpenShellSandboxResponse } from "../../../backends/openshell/gateway-client.ts";

export const AGENT_POLICY_PREFIX = "oce-agent-";
export const OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX = "oce-proxy-credential-";
export const OPEN_SHELL_STAGED_HTTP_RULE_PREFIX = "oce-staged-http-";
export const MANAGED_POLICY_BASELINE = "openclaw.dev/managed-policy-baseline-v1";

/** Unknown native selectors or numeric destinations cannot be proved disjoint. */
export function openShellHostMayOverlap(candidate: string, host: string): boolean {
  const selector = candidate.toLowerCase().replace(/\.$/, "");
  const target = host.toLowerCase().replace(/\.$/, "");
  return numericLastLabel(selector) || hostPatternsMayOverlap(selector, target);
}

/** OpenShell allowances compose, so another route must be provably disjoint. */
export function openShellNetworkRouteMayOverlap(
  policies: unknown,
  target: { readonly host: string; readonly port: number },
  exactRoutes: readonly string[] = [],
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

export function openShellAgentNetworkRules(additions: readonly SandboxNetworkGrant[]) {
  validateSandboxNetworkGrants(additions);
  return Object.fromEntries(
    additions.map((grant) => {
      if (!isLabelGlob(grant.host)) {
        throw new Error(
          "OpenShell grants support a single * within each DNS label; recursive and ambiguous globs are unsupported.",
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
      if (ports.length > 1024) {
        throw new Error("OpenShell grants support at most 1024 ports.");
      }
      const name = `${AGENT_POLICY_PREFIX}${grant.id}`;
      return [name, agentNetworkRule(name, grant.binary, grant.host, ports)];
    }),
  );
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
  if (!name.startsWith(AGENT_POLICY_PREFIX)) {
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

/** The create-time policy carries static restrictions and generated workspace access. */
export function openShellPolicyCandidate(
  baseline: Readonly<Record<string, unknown>>,
  snapshot: SandboxPolicySnapshot,
) {
  const network = asRecord(baseline.network_policies);
  if (network === undefined) {
    throw new Error("Missing Sandbox baseline policy.");
  }
  const defaults = asRecord(snapshot.defaults);
  if (defaults === undefined) {
    throw new Error("Invalid policy snapshot.");
  }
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
    network_policies: { ...baseRules, ...openShellAgentNetworkRules(snapshot.additions) },
  });
}
