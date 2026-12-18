import {
  executablesOverlap,
  pathCovered,
  type AgentRevision,
  type DeploymentPolicy,
} from "@openclaw-enterprise/contracts";
import type { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import type { OpenShellSandboxDriver } from "../drivers/sandbox/openshell/driver.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellCredentialMethodLimits,
  OpenShellPublicGitReadConflict,
} from "../drivers/sandbox/openshell/credential-policy.ts";

/** Qualify the installed native pair against the complete admitted deployment policy. */
export function supportsOpenShellCredentialDeployment({
  sandbox,
  proxy,
  policy,
  explain,
  revision,
  gatewayEndpoint,
}: {
  sandbox: OpenShellSandboxDriver;
  proxy: OpenShellCredentialProxyDriver;
  policy: DeploymentPolicy;
  revision?: Readonly<AgentRevision> | undefined;
  gatewayEndpoint?: string | undefined;
  explain?: ((reason: string) => void) | undefined;
}): boolean {
  try {
    const { credentialRoutes } = compileOpenShellCredentialPolicy(
      policy,
      revision?.sandboxPolicy?.defaults ?? sandbox.admitNetworkPolicy([], 1).defaults,
      proxy.nativeSourceOwner,
      revision,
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
            executablesOverlap(grant.binary, route.binary) &&
            grant.host.toLowerCase() === route.host.toLowerCase() &&
            grant.port === route.port &&
            grant.rules.some(({ allow }) => allow.method === "HEAD") &&
            deny_rules.some((deny) => pathCovered(grant.path, deny.path)),
        )
      ) {
        return false;
      }
    }
    if (revision) {
      const refusal = sandbox.credentialPolicyRefusal(revision, credentialRoutes, gatewayEndpoint);
      if (refusal) {
        explain?.(refusal);
        return false;
      }
    }
    return true;
  } catch (error) {
    if (error instanceof OpenShellPublicGitReadConflict) {
      explain?.(error.message);
    }
    return false;
  }
}
