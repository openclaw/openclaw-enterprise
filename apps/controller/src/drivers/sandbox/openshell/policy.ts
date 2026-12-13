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

function openShellHostClassIncludes(entries: readonly string[], character: string): boolean {
  const value = character.codePointAt(0)!;
  for (let index = 0; index < entries.length; index += 1) {
    const first = entries[index]!.codePointAt(0)!;
    if (entries[index + 1] === "-" && index + 2 < entries.length) {
      const last = entries[index + 2]!.codePointAt(0)!;
      if (first <= value && value <= last) {
        return true;
      }
      index += 2;
    } else if (first === value) {
      return true;
    }
  }
  return false;
}

/** Match one native DNS label against a concrete hostname, without regex backtracking. */
function openShellDnsLabelCovers(pattern: string, host: string): boolean {
  const selectors = Array.from(pattern);
  const characters = Array.from(host);
  // A position is reachable if the preceding pattern consumes exactly that many host characters.
  const reachable = new Uint8Array(characters.length + 1);
  reachable[0] = 1;
  for (let index = 0; index < selectors.length; index += 1) {
    const selector = selectors[index];
    if (selector === "*") {
      for (let position = 1; position < reachable.length; position += 1) {
        reachable[position] ||= reachable[position - 1]!;
      }
      continue;
    }

    let entries: readonly string[] | undefined;
    let negate = false;
    if (selector === "[") {
      // As in OpenShell's native glob, only ! negates a class and its first member can be ].
      negate = selectors[index + 1] === "!";
      const start = index + (negate ? 2 : 1);
      const end = selectors.indexOf("]", start + 1);
      if (end === -1) {
        return false;
      }
      entries = selectors.slice(start, end);
      index = end;
    }
    for (let position = characters.length; position >= 1; position -= 1) {
      const character = characters[position - 1]!;
      const matches =
        entries === undefined
          ? selector === "?" || selector === character
          : openShellHostClassIncludes(entries, character) !== negate;
      reachable[position] = reachable[position - 1] && matches ? 1 : 0;
    }
    reachable[0] = 0;
  }
  return reachable[characters.length] === 1;
}

/** A single wildcard stays in its DNS label. A leading ** consumes one or more labels. */
export function openShellHostCovers(candidate: string, host: string): boolean {
  const lower = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  // A selector that ends in a dot has an empty label: OpenShell matches no host with it.
  const selector = lower(candidate);
  const target = lower(host).replace(/\.$/, "");
  if (/[\p{White_Space}{}]/u.test(selector)) {
    return false;
  }
  const patternLabels = selector.split(".");
  const [first, ...rest] = patternLabels;
  const targetLabels = target.split(".");
  const recursive = first === "**";
  const suffix = recursive ? rest : patternLabels;
  const extraLabels = targetLabels.length - suffix.length;
  if (
    (selector.includes("*") &&
      ((patternLabels.length < 3 && (first === "*" || recursive)) ||
        (first?.includes("**") && !recursive) ||
        rest.some((label) => label.includes("*") && label !== "*"))) ||
    (recursive ? extraLabels < 1 : extraLabels !== 0) ||
    targetLabels.some((label) => label.length === 0)
  ) {
    return false;
  }
  return suffix.every(
    (label, index) =>
      label.length > 0 && openShellDnsLabelCovers(label, targetLabels[index + extraLabels]!),
  );
}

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
      return [
        name,
        {
          name,
          binaries: [{ path: grant.binary }],
          endpoints: [
            {
              host: grant.host,
              ports,
              tls: "NETWORK_TLS_MODE_SKIP",
              enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
            },
          ],
        },
      ];
    }),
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
