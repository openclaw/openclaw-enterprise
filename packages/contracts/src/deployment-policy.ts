import {
  requestCovered,
  requestPolicyCovered,
  disjointRequests,
  hostCovered,
  intersectPorts,
  portsCovered,
  validateMatches,
  validateInjectionRules,
} from "./deployment-request-match.ts";
import { compiledPathCovered, numberedRequestPath } from "./request-path.ts";
import { isIP } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { publicCaBundle } from "@openclaw-enterprise/utils";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ErrorDetail } from "./api/common.ts";
import type { ConnectionEndpoint } from "./connection-templates.ts";
import type {
  CredentialInjectionPolicy,
  CredentialInjectionRule,
  CredentialProxyRouting,
  DeploymentCredentialBinding,
  DeploymentRequestMatch,
  NetworkAccessPolicy,
} from "./credential-deployment.ts";
import {
  type SandboxNetworkGrant,
  validDnsHost,
  SandboxNetworkGrantSchema,
} from "./sandbox-policy.ts";

// Capability checks are trusted Driver code. Keep an unavailable Driver's exception out of admission errors.
function supported(check: () => boolean | undefined): boolean {
  try {
    return check() === true;
  } catch {
    return false;
  }
}

/** Only trusted Drivers can attest to the enforcement of a compiled numbered route. */
interface NumberedRequestCapabilities {
  readonly supportsAgentSubject?: boolean;
  readonly supportsNumericPathSegments?: boolean;
  readonly enforcesTls?: boolean;
  readonly distinguishesExecutable?: boolean;
}

function isNumbered(rule: DeploymentRequestMatch): boolean {
  return rule.requestPolicy?.type === "http" && numberedRequestPath(rule.requestPolicy.path);
}

function supportsNumberedRequest(
  rule: DeploymentRequestMatch,
  capabilities: NumberedRequestCapabilities,
): boolean {
  return (
    capabilities.supportsNumericPathSegments === true &&
    capabilities.enforcesTls === true &&
    (rule.subject === "agent"
      ? capabilities.supportsAgentSubject === true
      : capabilities.distinguishesExecutable === true)
  );
}

/** A selected Sandbox offering these capabilities enforces the subject, destination and port. */
export interface NetworkPolicyCapabilities extends NumberedRequestCapabilities {
  readonly wildcards: boolean;
  readonly portRanges: boolean;
  /** Qualifies the complete allowlist, including default routes, request restrictions and executable/port isolation. */
  readonly supportsNetworkPolicy: (policy: NetworkAccessPolicy) => boolean;
}

export function sandboxNetworkGrantsWithinCeiling(
  grants: readonly DeploymentRequestMatch[],
  ceiling: readonly DeploymentRequestMatch[],
): boolean {
  return grants.every((grant) => requestCovered(grant, ceiling));
}

/** Existing Agent grants have already passed SandboxNetworkGrantSchema and the Sandbox transport contract.
 * A request restriction always requires explicit support from the enforcing Sandbox. */
export function networkGrantAdmissionDetails(
  grants: readonly DeploymentRequestMatch[],
  ceiling: readonly DeploymentRequestMatch[],
  capabilities: Pick<NetworkPolicyCapabilities, "wildcards" | "portRanges"> &
    Partial<NetworkPolicyCapabilities>,
  pointer: string,
): ErrorDetail[] {
  const details: ErrorDetail[] = [];
  grants.forEach((grant, index) => {
    const path = `${pointer}/${index}`;
    if (
      grant.subject === "agent" &&
      (capabilities.supportsAgentSubject !== true || !capabilities.supportsNetworkPolicy)
    ) {
      details.push(invalid(path, "The Sandbox cannot enforce an Agent-wide grant."));
    }
    // A literal can be covered by a numbered ceiling. Ignore that authority on
    // an unqualified Driver without discarding independent literal grants.
    const numbered = supportsNumberedRequest(grant, capabilities);
    if (
      !requestCovered(grant, numbered ? ceiling : ceiling.filter((limit) => !isNumbered(limit)))
    ) {
      details.push({
        path,
        code: "OUTSIDE_CEILING",
        message: "The grant exceeds the Installation delegation ceiling.",
      });
    }
    if (
      (!capabilities.wildcards && grant.host.startsWith("*.")) ||
      (!capabilities.portRanges && grant.ports.some(({ from, to }) => from !== to))
    ) {
      details.push({
        path,
        code: "INVALID_VALUE",
        message: "The Driver does not support the requested wildcard or port range.",
      });
    }
    if (!numbered && isNumbered(grant)) {
      details.push(
        invalid(
          path,
          "Numbered requests require verified TLS, subject and numeric path enforcement.",
        ),
      );
    }
    if (grant.requestPolicy && !capabilities.supportsNetworkPolicy) {
      details.push(
        invalid(path, "The Sandbox cannot enforce this complete network request match."),
      );
    }
  });
  if (
    !details.length &&
    capabilities.supportsNetworkPolicy &&
    !supported(() => capabilities.supportsNetworkPolicy?.({ allowed: grants }))
  ) {
    details.push(
      invalid(pointer, "The Sandbox cannot enforce the complete effective network policy."),
    );
  }
  return details;
}

function deploymentNetworkAccessDetails(
  policy: NetworkAccessPolicy,
  ceiling: readonly DeploymentRequestMatch[],
  capabilities: NetworkPolicyCapabilities,
): ErrorDetail[] {
  const pointer = "/networkAccessPolicy/allowed";
  if (
    !policy ||
    !Array.isArray(policy.allowed) ||
    Object.keys(policy).some((key) => key !== "allowed")
  ) {
    return [
      { path: pointer, code: "INVALID_VALUE", message: "Supply the network access allowlist." },
    ];
  }
  const details = validateMatches(policy.allowed, pointer);
  if (details.length) {
    return details;
  }
  if (typeof capabilities?.supportsNetworkPolicy !== "function") {
    return [invalid(pointer, "The selected Sandbox has no qualified network enforcement.")];
  }
  return networkGrantAdmissionDetails(policy.allowed, ceiling, capabilities, pointer);
}

/** From the selected enforcing implementation. Source, Plugin and workload input cannot declare capabilities. */
export interface CredentialInjectionCapabilities extends NumberedRequestCapabilities {
  readonly distinguishesExecutable: boolean;
  readonly distinguishesPort: boolean;
  readonly rejectsStaleAndMisplacedPlaceholders: boolean;
  /** Qualifies the complete request and presentation for the binding identified by the placeholder. */
  readonly supportsBindingRequest: (
    binding: DeploymentCredentialBinding,
    match: CredentialInjectionRule,
    deployment: DeploymentPolicy,
  ) => boolean;
}

// If the proxy cannot observe a dimension, inspect every caller the Sandbox can send
// there. A credentialless allowance for a second executable can invalidate the pair.
function safelyComposed(
  rule: DeploymentRequestMatch,
  bindingRules: readonly DeploymentRequestMatch[],
  network: NetworkAccessPolicy,
  proxy: CredentialInjectionCapabilities,
): boolean {
  if (proxy.distinguishesExecutable === true && proxy.distinguishesPort === true) {
    return true;
  }
  return network.allowed.every((reachable) => {
    if (
      (proxy.distinguishesExecutable === true && reachable.binary !== rule.binary) ||
      disjointRequests(rule.requestPolicy, reachable.requestPolicy)
    ) {
      return true;
    }
    const ruleCoversReachableHost = hostCovered(reachable.host, rule.host);
    if (!ruleCoversReachableHost && !hostCovered(rule.host, reachable.host)) {
      return true;
    }
    const ports =
      proxy.distinguishesPort === true
        ? intersectPorts(reachable.ports, rule.ports)
        : reachable.ports;
    const requestPolicy = requestPolicyCovered(reachable.requestPolicy, rule.requestPolicy)
      ? reachable.requestPolicy
      : rule.requestPolicy;
    return (
      !ports.length ||
      requestCovered(
        {
          ...reachable,
          host: ruleCoversReachableHost ? reachable.host : rule.host,
          ports,
          ...(requestPolicy && { requestPolicy }),
        },
        bindingRules,
      )
    );
  });
}

function invalid(path: string, message: string): ErrorDetail {
  return { path, code: "INVALID_VALUE", message };
}

function sourceCoversRequest(
  destinations: CredentialBindingAuthority["destinations"],
  rule: DeploymentRequestMatch,
  numbered: boolean,
): boolean {
  // A transport-only grant can reach any path. An exact source host and all requested
  // ports must authorize that reach, even if network access was independently approved.
  if (!validDnsHost(rule.host)) {
    return false;
  }
  const policy = rule.requestPolicy;
  const path = policy?.path ?? "/**";
  const approvedPorts = destinations
    .filter(
      (endpoint) =>
        endpoint?.host === rule.host &&
        Number.isInteger(endpoint.port) &&
        (endpoint.method === null ||
          (policy?.type === "http" && endpoint.method === policy.method)) &&
        (numbered || !numberedRequestPath(endpoint.path)) &&
        compiledPathCovered(path, endpoint.path),
    )
    .map(({ port }) => ({ from: port, to: port }));
  return portsCovered(rule.ports, approvedPorts);
}

export interface CredentialBindingAuthority {
  /** Preserve each static destination's HTTP method. Use null only for source endpoints without a method restriction. */
  readonly destinations: readonly (ConnectionEndpoint & { readonly method: string | null })[];
  /** Reviewed requests for the named Plugin connection or admitted model/repository profile. */
  readonly allowedRequests: readonly CredentialInjectionRule[];
  readonly projection: DeploymentCredentialBinding["projection"];
}

/** The proposed network and credential configuration for one deployment. */
export interface DeploymentPolicy {
  readonly networkAccessPolicy: NetworkAccessPolicy;
  /** One authorized source binding and reviewed projection for each consumer. */
  readonly bindings: readonly DeploymentCredentialBinding[];
  readonly injectionPolicies: readonly CredentialInjectionPolicy[];
}

/** OCC supplies the current authority and enforcement capabilities for this deployment. */
export interface DeploymentPolicyValidationContext {
  readonly ceiling: readonly (SandboxNetworkGrant | DeploymentRequestMatch)[];
  readonly sandbox: NetworkPolicyCapabilities;
  /** OCC resolves source and consumer authority. Plugin authority includes only the named connection's reviewed request rules. */
  readonly authorityForBinding?: (
    identity: Pick<DeploymentCredentialBinding, "bindingRef" | "sourceRef" | "consumer">,
  ) => CredentialBindingAuthority | undefined;
  /** False only for a target known to have no issued placeholders. Retain the guard through withdrawal. */
  readonly targetMayHoldPlaceholders: boolean;
  readonly proxy?: CredentialInjectionCapabilities;
}

export function validateDeploymentPolicy(
  policy: DeploymentPolicy,
  context: DeploymentPolicyValidationContext,
): ErrorDetail[] {
  const { networkAccessPolicy } = policy;
  const { proxy } = context;
  const unmatchedBindings = new Map<
    string,
    { binding: DeploymentCredentialBinding; authority: CredentialBindingAuthority }
  >();
  const environments = new Set<string>();
  for (const [index, binding] of policy.bindings.entries()) {
    const path = `/bindings/${index}`;
    if (
      typeof binding?.bindingRef !== "string" ||
      !binding.bindingRef.length ||
      unmatchedBindings.has(binding.bindingRef)
    ) {
      return [invalid(path, "Each deployment binding needs a distinct identity.")];
    }
    const projection = binding.projection;
    if (
      !projection ||
      typeof projection.environment !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(projection.environment) ||
      environments.has(projection.environment)
    ) {
      return [invalid(path, "Each binding needs a distinct environment variable.")];
    }
    const consumer = binding.consumer;
    if (
      !["plugin", "model", "repository"].includes(consumer?.kind) ||
      Object.keys(projection).some((key) => key !== "environment")
    ) {
      return [invalid(path, "The binding needs a supported consumer and credential environment.")];
    }
    const { bindingRef, sourceRef } = binding;
    let authority: CredentialBindingAuthority | undefined;
    try {
      authority = context.authorityForBinding?.({ bindingRef, sourceRef, consumer });
    } catch {
      return [invalid(path, "The binding's current authority is unavailable.")];
    }
    if (
      !authority ||
      !isDeepStrictEqual(authority.projection, projection, { skipPrototype: true }) ||
      !Array.isArray(authority.destinations) ||
      !authority.destinations.length ||
      !Array.isArray(authority.allowedRequests) ||
      !authority.allowedRequests.length ||
      validateInjectionRules(authority.allowedRequests, path).length
    ) {
      return [
        invalid(
          path,
          "The binding needs current source destinations, reviewed requests and a matching credential projection.",
        ),
      ];
    }
    unmatchedBindings.set(bindingRef, { binding, authority });
    environments.add(projection.environment);
  }
  const details = deploymentNetworkAccessDetails(
    networkAccessPolicy,
    context.ceiling,
    context.sandbox,
  );
  if (details.length) {
    return details;
  }
  if (
    context.targetMayHoldPlaceholders !== false &&
    networkAccessPolicy.allowed.length &&
    (proxy?.rejectsStaleAndMisplacedPlaceholders !== true ||
      (networkAccessPolicy.allowed.some((rule) => rule.subject === "agent") &&
        proxy.supportsAgentSubject !== true))
  ) {
    return [
      invalid(
        "/injectionPolicies",
        "Withdrawal requires the proxy to reject previously issued placeholders on the remaining network routes.",
      ),
    ];
  }
  for (const [index, injectionPolicy] of policy.injectionPolicies.entries()) {
    const path = `/injectionPolicies/${index}`;
    const resolved = unmatchedBindings.get(injectionPolicy?.bindingRef);
    if (
      !resolved ||
      !Array.isArray(injectionPolicy.allowedRequests) ||
      !injectionPolicy.allowedRequests.length ||
      Object.keys(injectionPolicy).some((key) => key !== "bindingRef" && key !== "allowedRequests")
    ) {
      return [invalid(path, "Supply one nonempty injection policy for each admitted binding.")];
    }
    const { binding, authority } = resolved;
    unmatchedBindings.delete(binding.bindingRef);
    if (proxy?.rejectsStaleAndMisplacedPlaceholders !== true || !proxy.supportsBindingRequest) {
      return [
        invalid(
          path,
          "The selected proxy must reject stale and misplaced placeholders before forwarding.",
        ),
      ];
    }
    const allowedRequests = injectionPolicy.allowedRequests;
    const issues = validateInjectionRules(allowedRequests, path + "/allowedRequests");
    if (issues.length) {
      return issues;
    }
    for (const [i, rule] of allowedRequests.entries()) {
      const pointer = `${path}/allowedRequests/${i}`;
      const sameHeader = (other: CredentialInjectionRule) =>
        other.presentation.header.toLowerCase() === rule.presentation.header.toLowerCase();
      const numbered =
        supportsNumberedRequest(rule, context.sandbox) && supportsNumberedRequest(rule, proxy);
      const usable = (candidate: DeploymentRequestMatch) => numbered || !isNumbered(candidate);
      if (
        !sourceCoversRequest(authority.destinations, rule, numbered) ||
        !requestCovered(
          rule,
          authority.allowedRequests.filter(
            (candidate) => sameHeader(candidate) && usable(candidate),
          ),
        )
      ) {
        return [
          invalid(
            pointer,
            "The request exceeds the source destinations or reviewed requests for this binding.",
          ),
        ];
      }
      // A literal network route may itself rely on a numbered Installation
      // ceiling. Check the original ceiling as well as the effective network.
      if (
        (!numbered && !requestCovered(rule, context.ceiling.filter(usable))) ||
        !requestCovered(rule, networkAccessPolicy.allowed.filter(usable))
      ) {
        return [
          invalid(
            pointer,
            "Credential injection requires an independent network allowance for the complete request.",
          ),
        ];
      }
      if (
        (rule.subject === "agent" && proxy.supportsAgentSubject !== true) ||
        !usable(rule) ||
        !supported(() => proxy.supportsBindingRequest(binding, rule, policy)) ||
        !safelyComposed(rule, allowedRequests.filter(sameHeader), networkAccessPolicy, proxy)
      ) {
        return [
          invalid(
            pointer,
            "The selected Sandbox and proxy cannot enforce this binding's complete request and presentation.",
          ),
        ];
      }
    }
  }
  if (unmatchedBindings.size) {
    return [invalid("/injectionPolicies", "An admitted binding is missing its injection policy.")];
  }
  return [];
}

const strict = { additionalProperties: false } as const;
const { host, ports } = SandboxNetworkGrantSchema.properties;
const destinationSchema = Type.Object({ host, ports }, strict);
const routingSchema = Type.Object(
  {
    endpoint: Type.Object(
      { host: Type.String(), port: Type.Integer({ minimum: 1, maximum: 65535 }) },
      strict,
    ),
    destinations: Type.Array(destinationSchema),
    publicTrustBundlePem: Type.Optional(Type.String()),
  },
  strict,
);

/** For a standalone proxy, before Sandbox creation. Routing never creates a network grant. */
export function credentialProxyRoutingDetails(
  network: NetworkAccessPolicy,
  routing: CredentialProxyRouting,
  canEnforceRouting: (routing: CredentialProxyRouting, policy: NetworkAccessPolicy) => boolean,
): ErrorDetail[] {
  const pointer = "/proxyRouting";
  if (
    !Check(routingSchema, routing) ||
    !(isIP(routing.endpoint.host) || validDnsHost(routing.endpoint.host))
  ) {
    return [invalid(pointer, "Supply an exact proxy endpoint and its mandatory destinations.")];
  }
  for (const destination of routing.destinations) {
    if (
      !validDnsHost(destination.host.replace(/^\*\./, "")) ||
      destination.ports.some(({ from, to }) => from > to)
    ) {
      return [
        invalid(pointer + "/destinations", "Supply valid proxy destination hosts and port ranges."),
      ];
    }
  }
  if (routing.publicTrustBundlePem !== undefined) {
    try {
      publicCaBundle(routing.publicTrustBundlePem);
    } catch {
      return [invalid(pointer + "/publicTrustBundlePem", "Supply only public CA certificates.")];
    }
  }
  // A misplaced placeholder can be sent on a credentialless connection. Route all
  // allowed destinations through the guard, even after a single binding is withdrawn.
  for (const grant of network.allowed) {
    const routedPorts = routing.destinations
      .filter((route) => hostCovered(grant.host, route.host))
      .flatMap((route) => route.ports);
    if (!portsCovered(grant.ports, routedPorts)) {
      return [
        invalid(
          pointer + "/destinations",
          "The mandatory proxy routes must cover every allowed destination and port.",
        ),
      ];
    }
  }
  if (!supported(() => canEnforceRouting(routing, network))) {
    return [
      invalid(
        pointer,
        "The Sandbox cannot install the required trust and prevent direct access before launch.",
      ),
    ];
  }
  return [];
}
