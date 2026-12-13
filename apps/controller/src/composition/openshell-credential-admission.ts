import { pathCovered, type DeploymentPolicy } from "@openclaw-enterprise/contracts";
import type { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import type { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import {
  compileOpenShellCredentialPolicy,
  OpenShellCredentialRouteConflict,
  openShellCredentialMethodLimits,
} from "../drivers/sandbox/openshell/credential-policy.ts";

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
    const { credentialRoutes } = compileOpenShellCredentialPolicy(
      policy,
      sandbox.admitNetworkPolicy([], 1).defaults,
      proxy.nativeSourceOwner,
    );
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
  } catch (error) {
    // A named compile refusal tells the operator what to change; the generic one does not.
    if (error instanceof OpenShellCredentialRouteConflict) {
      explain?.(error.message);
    }
    return false;
  }
}
