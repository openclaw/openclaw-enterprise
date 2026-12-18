import { hostPatternsMayOverlap } from "./host-pattern.ts";
import { intersectPorts, pathCovered, validateMatches } from "./deployment-request-match.ts";
import { validRequestPath } from "./request-path.ts";
import type { DeploymentCredentialBinding } from "./credential-deployment.ts";
import { isIP } from "node:net";
import { immutableCopy, numericLastLabel } from "@openclaw-enterprise/utils";
import type { DeploymentRequestMatch, DeploymentRequestPolicy } from "./credential-deployment.ts";
import { validateSandboxNetworkGrants, type SandboxNetworkGrant } from "./sandbox-policy.ts";

/** OCC-owned integration access, separate from editable Agent additions. */
export interface SandboxDeploymentNetworkGrant extends SandboxNetworkGrant {
  readonly bindingRef: string;
  readonly requestPolicy: Extract<DeploymentRequestPolicy, { readonly type: "http" }>;
}

export const MAX_SANDBOX_DEPLOYMENT_NETWORK_GRANTS = 256;

export function sandboxDeploymentNetworkRequests(
  grants: readonly SandboxDeploymentNetworkGrant[],
): readonly DeploymentRequestMatch[] {
  return immutableCopy(checkedRequests(grants));
}

/** Validate a separate integration input without changing the Agent's approval limit. */
export function validateSandboxDeploymentNetworkGrants(
  value: readonly SandboxDeploymentNetworkGrant[],
): void {
  checkedRequests(value);
}

// Validate before projection so an unsupported selector cannot disappear from a generated grant.
function checkedRequests(
  value: readonly SandboxDeploymentNetworkGrant[],
): DeploymentRequestMatch[] {
  if (!Array.isArray(value) || value.length > MAX_SANDBOX_DEPLOYMENT_NETWORK_GRANTS) {
    throw new Error("Deployment network policy permits at most 256 grants.");
  }
  const grants: SandboxNetworkGrant[] = [];
  const requests: DeploymentRequestMatch[] = [];
  for (const entry of value) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).some(
        (key) => !["id", "binary", "host", "ports", "bindingRef", "requestPolicy"].includes(key),
      )
    ) {
      throw new Error("Invalid deployment network grant.");
    }
    const { id, binary, host, ports, bindingRef, requestPolicy } = entry;
    if (
      typeof bindingRef !== "string" ||
      !/^[a-z][a-z0-9_:-]{0,127}$/u.test(bindingRef) ||
      typeof host !== "string" ||
      isIP(host) !== 0 ||
      numericLastLabel(host) ||
      requestPolicy?.type !== "http"
    ) {
      throw new Error(
        "Deployment grants need unique IDs, DNS patterns, HTTP limits and a binding owner.",
      );
    }
    grants.push({ id, binary, host, ports });
    requests.push({ binary, host, ports, requestPolicy });
  }
  validateSandboxNetworkGrants(grants, "/deploymentGrants");
  if (validateMatches(requests, "/deploymentGrants").length) {
    throw new Error("The deployment request constraints are invalid.");
  }
  return requests;
}

/**
 * Verify that no uncredentialed request overlaps any credentialed (host, port, path),
 * regardless of HTTP method or executable, preventing credential leakage on redirects.
 */
export function deploymentNetworkDisjointFromCredentials(
  uncredentialed: readonly DeploymentRequestMatch[],
  bindings: readonly DeploymentCredentialBinding[],
): boolean {
  const credentialed = bindings.flatMap(({ injectionPolicy }) => injectionPolicy.allowedRequests);
  for (const request of uncredentialed) {
    const requestHost = request.host.toLowerCase();
    const requestPath = request.requestPolicy?.path;
    for (const credential of credentialed) {
      const credentialHost = credential.host.toLowerCase();
      if (!hostPatternsMayOverlap(requestHost, credentialHost)) {
        continue;
      }
      if (intersectPorts(request.ports, credential.ports).length === 0) {
        continue;
      }
      const credentialPath = credential.requestPolicy?.path;
      if (
        requestPath === undefined ||
        credentialPath === undefined ||
        !validRequestPath(requestPath, true) ||
        !validRequestPath(credentialPath, true) ||
        pathCovered(requestPath, credentialPath) ||
        pathCovered(credentialPath, requestPath)
      ) {
        return false;
      }
    }
  }
  return true;
}
