import { hostCovered, intersectPorts, pathCovered } from "./deployment-request-match.ts";
import { validRequestPath } from "./request-path.ts";
import type { CredentialInjectionPolicy } from "./credential-deployment.ts";
import { isIP } from "node:net";
import { immutableCopy, numericLastLabel } from "@openclaw-enterprise/utils";
import type { DeploymentRequestMatch, DeploymentRequestPolicy } from "./credential-deployment.ts";
import { ANY_EXECUTABLE, validateMatches } from "./deployment-request-match.ts";
import { validateSandboxNetworkGrants, type SandboxNetworkGrant } from "./sandbox-policy.ts";

/** OCC-owned integration access, separate from editable Agent additions. */
export interface SandboxDeploymentNetworkGrant extends SandboxNetworkGrant {
  readonly bindingRef: string;
  readonly requestPolicy: Extract<DeploymentRequestPolicy, { readonly type: "http" }>;
  readonly subject?: "agent";
}

export const MAX_SANDBOX_DEPLOYMENT_NETWORK_GRANTS = 256;

export function sandboxDeploymentNetworkRequests(
  grants: readonly SandboxDeploymentNetworkGrant[],
): readonly DeploymentRequestMatch[] {
  return immutableCopy(
    grants.map(({ binary, subject, host, ports, requestPolicy }) => ({
      ...(subject === "agent" ? { subject } : { binary }),
      host,
      ports,
      requestPolicy,
    })),
  );
}

/** Validate a separate integration input without changing the Agent's 32-grant schema. */
export function validateSandboxDeploymentNetworkGrants(
  value: readonly SandboxDeploymentNetworkGrant[],
): void {
  if (!Array.isArray(value) || value.length > MAX_SANDBOX_DEPLOYMENT_NETWORK_GRANTS) {
    throw new Error("Deployment network policy permits at most 256 grants.");
  }
  const ids = new Set<string>();
  for (const entry of value) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).some(
        (key) =>
          !["id", "binary", "host", "ports", "bindingRef", "requestPolicy", "subject"].includes(
            key,
          ),
      )
    ) {
      throw new Error("Invalid deployment network grant.");
    }
    const { id, binary, host, ports, bindingRef, requestPolicy, subject } = entry;
    validateSandboxNetworkGrants([{ id, binary, host, ports }], "/deploymentGrants");
    if (
      ids.has(id) ||
      typeof bindingRef !== "string" ||
      !/^[a-z][a-z0-9_:-]{0,127}$/u.test(bindingRef) ||
      host.includes("*") ||
      isIP(host) !== 0 ||
      numericLastLabel(host) ||
      (subject !== undefined && (subject !== "agent" || binary !== ANY_EXECUTABLE)) ||
      requestPolicy?.type !== "http"
    ) {
      throw new Error(
        "Deployment grants need unique IDs, exact hosts, HTTP limits and a binding owner.",
      );
    }
    ids.add(id);
  }
  if (validateMatches(sandboxDeploymentNetworkRequests(value), "/deploymentGrants").length) {
    throw new Error("The deployment request constraints are invalid.");
  }
}

/**
 * Verify that no uncredentialed request overlaps any credentialed (host, port, path),
 * regardless of HTTP method or executable, preventing credential leakage on redirects.
 */
export function deploymentNetworkDisjointFromCredentials(
  uncredentialed: readonly DeploymentRequestMatch[],
  injectionPolicies: readonly CredentialInjectionPolicy[],
): boolean {
  const credentialed = injectionPolicies.flatMap((policy) => policy.allowedRequests);
  for (const request of uncredentialed) {
    const requestHost = request.host.toLowerCase();
    const requestPath = request.requestPolicy?.path;
    for (const credential of credentialed) {
      const credentialHost = credential.host.toLowerCase();
      if (!hostCovered(requestHost, credentialHost) && !hostCovered(credentialHost, requestHost)) {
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
