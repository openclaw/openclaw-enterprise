import { pathCovered, type DeploymentPolicy } from "@openclaw-enterprise/contracts";
import type { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import type { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellCredentialMethodLimits,
  openShellCredentialPathsOverlap,
  OpenShellPublicGitReadConflict,
} from "../drivers/sandbox/openshell/credential-policy.ts";
import { openShellNetworkRouteMayOverlap } from "../drivers/sandbox/openshell/policy.ts";

// OpenShell selects a credential by endpoint path, so two direct bindings on the same host and
// port need disjoint paths. Identify bindings only by their saved environment variable names so
// a deployer with operate-only Source access never learns Source display names or Template hosts.
function directRouteOverlapReason(policy: DeploymentPolicy): string | undefined {
  const direct = policy.bindings
    .filter(({ consumer }) => consumer.kind === "credential_source")
    .map(({ bindingRef, projection }) => ({
      environment: projection.environment,
      requests: (
        policy.injectionPolicies.find((entry) => entry.bindingRef === bindingRef)
          ?.allowedRequests ?? []
      ).flatMap(({ host, ports, requestPolicy }) => {
        const port = ports[0]?.from;
        return port !== undefined &&
          ports.length === 1 &&
          ports[0]?.to === port &&
          requestPolicy?.type === "http"
          ? [{ host: host.toLowerCase(), port, path: requestPolicy.path }]
          : [];
      }),
    }));
  for (let index = 1; index < direct.length; index += 1) {
    const current = direct[index]!;
    for (let earlierIndex = 0; earlierIndex < index; earlierIndex += 1) {
      const earlier = direct[earlierIndex]!;
      if (
        current.requests.some((request) =>
          earlier.requests.some(
            (other) =>
              request.host === other.host &&
              request.port === other.port &&
              openShellCredentialPathsOverlap(request.path, other.path),
          ),
        )
      ) {
        return `The direct credential Sources bound to ${earlier.environment} and ${current.environment} approve overlapping paths on the same host and port. Make their Template paths disjoint or remove one binding.`;
      }
    }
  }
  return undefined;
}

// The compile refuses a credential route that an Installation default network rule may reach,
// unless the model route owns that host and port; name the direct route it refused for that.
function directRouteDefaultsReason(
  policy: DeploymentPolicy,
  defaults: unknown,
): string | undefined {
  const requests = (kind: "model" | "credential_source") =>
    policy.bindings
      .filter(({ consumer }) => consumer.kind === kind)
      .flatMap(({ bindingRef, projection }) =>
        (
          policy.injectionPolicies.find((entry) => entry.bindingRef === bindingRef)
            ?.allowedRequests ?? []
        ).map(({ host, ports }) => ({
          environment: projection.environment,
          host: host.toLowerCase(),
          port: ports[0]?.from ?? 0,
        })),
      );
  const model = requests("model");
  const reached = requests("credential_source").find(
    ({ host, port }) =>
      !model.some((route) => route.host === host && route.port === port) &&
      openShellNetworkRouteMayOverlap(defaults, { host, port }),
  );
  return (
    reached &&
    `An Installation default network rule already reaches a destination that the direct credential Source bound to ${reached.environment} approves. Remove it from the Source's Template, or ask an Installation administrator to remove the rule.`
  );
}

// The OpenShell Sandbox adds a node enrollment rule for the Workspace route's host and port, on
// every path unless the route is inspected, so a direct route there is admitted but never
// confirmed ready. Refuse that host and port whatever the Template path, naming the binding.
function directRouteWorkspaceReason(
  policy: DeploymentPolicy,
  gatewayEndpoint: string | undefined,
): string | undefined {
  if (gatewayEndpoint === undefined) {
    return undefined;
  }
  let endpoint: URL;
  try {
    endpoint = new URL(gatewayEndpoint);
  } catch {
    return undefined;
  }
  const host = endpoint.hostname.toLowerCase();
  const port =
    endpoint.port === ""
      ? endpoint.protocol === "ws:" || endpoint.protocol === "http:"
        ? 80
        : 443
      : Number(endpoint.port);
  for (const binding of policy.bindings) {
    if (binding.consumer.kind !== "credential_source") {
      continue;
    }
    const requests =
      policy.injectionPolicies.find((entry) => entry.bindingRef === binding.bindingRef)
        ?.allowedRequests ?? [];
    if (
      requests.some(
        (request) =>
          request.host.toLowerCase() === host &&
          request.ports.some(({ from, to }) => from <= port && port <= to),
      )
    ) {
      return `The direct credential Source bound to ${binding.projection.environment} approves the Installation's Workspace route host and port. Remove that destination from its Template or remove the binding.`;
    }
  }
  return undefined;
}

/** Qualify the installed native pair against the complete admitted deployment policy. */
export function supportsOpenShellCredentialDeployment({
  sandbox,
  proxy,
  policy,
  gatewayEndpoint,
  explain,
}: {
  sandbox: OpenShellSandboxDriver;
  proxy: OpenShellCredentialProxyDriver;
  policy: DeploymentPolicy;
  gatewayEndpoint?: string | undefined;
  explain?: ((reason: string) => void) | undefined;
}): boolean {
  try {
    const defaults = sandbox.admitNetworkPolicy([], 1).defaults;
    let credentialRoutes: ReturnType<typeof compileOpenShellCredentialPolicy>["credentialRoutes"];
    try {
      ({ credentialRoutes } = compileOpenShellCredentialPolicy(
        policy,
        defaults,
        proxy.nativeSourceOwner,
      ));
    } catch (error) {
      if (error instanceof OpenShellPublicGitReadConflict) {
        explain?.(error.message);
        return false;
      }
      const reason =
        directRouteOverlapReason(policy) ?? directRouteDefaultsReason(policy, defaults);
      if (reason !== undefined) {
        explain?.(reason);
      }
      return false;
    }
    // OCC already intersected the requests with each Source Template. In OpenShell
    // a denial wins across endpoints, so a narrower HEAD grant could be ineffective.
    // Refuse that conflict on admission. Withdrawal must still compile saved policies.
    for (const route of credentialRoutes) {
      const { deny_rules } = openShellCredentialMethodLimits(route);
      if (
        deny_rules &&
        credentialRoutes.some(
          (grant) =>
            grant.protocol === "rest" &&
            grant.binding.bindingRef === route.binding.bindingRef &&
            grant.binary === route.binary &&
            grant.host.toLowerCase() === route.host.toLowerCase() &&
            grant.port === route.port &&
            grant.rules.some(({ allow }) => allow.method === "HEAD") &&
            deny_rules.some((deny) => pathCovered(grant.path, deny.path)),
        )
      ) {
        return false;
      }
    }
    const workspaceReason = directRouteWorkspaceReason(policy, gatewayEndpoint);
    if (workspaceReason !== undefined) {
      explain?.(workspaceReason);
      return false;
    }
    // TODO(1.0 strict policy): require HTTPS when native support is available.
    return true;
  } catch {
    return false;
  }
}
