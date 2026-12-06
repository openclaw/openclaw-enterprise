import { isDeepStrictEqual } from "node:util";

import {
  ANY_EXECUTABLE,
  injectionRequestMatch,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";
import { SandboxNetworkPolicyConflictError } from "@openclaw-enterprise/occ";

import { isGitHubJobLogRequest } from "../../repo/github/access/registry.ts";
import { githubActionsStorageHosts } from "../../repo/github/actions-storage.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";
import {
  OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX,
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "./policy.ts";

export const downloadRuleName = OPEN_SHELL_PROXY_CREDENTIAL_RULE_PREFIX + "actions-downloads-v1";
const hosts = new Set<string>(githubActionsStorageHosts);

export function githubActionsDownloadRequests(): DeploymentRequestMatch[] {
  return githubActionsStorageHosts.map((host) => ({
    binary: ANY_EXECUTABLE,
    host,
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: "/**" },
  }));
}

function targetsStorage({ host, ports }: DeploymentRequestMatch): boolean {
  return hosts.has(host.toLowerCase()) && ports.some(({ from, to }) => from <= 443 && to >= 443);
}

/** The saved destinations are the ceiling. A job grant alone cannot extend an older revision. */
export function hasSavedDownloads(policy: DeploymentPolicy): boolean {
  const saved = policy.networkAccessPolicy.allowed.filter(targetsStorage);
  if (saved.length === 0) {
    return false;
  }
  const jobs = policy.injectionPolicies.some(
    ({ bindingRef, allowedRequests }) =>
      bindingRef === "repository" &&
      allowedRequests.some((rule) => isGitHubJobLogRequest(injectionRequestMatch(rule))),
  );
  const credentials = policy.injectionPolicies.flatMap(({ allowedRequests }) =>
    allowedRequests.filter(targetsStorage),
  );
  if (!jobs) {
    // Preserve independent access, including direct credentials. A whole-Agent public
    // storage download must never fall through to ordinary public rules on recovery.
    if (
      saved.some(
        (request) =>
          request.binary === ANY_EXECUTABLE &&
          request.requestPolicy?.type === "http" &&
          request.requestPolicy.method === "GET" &&
          request.requestPolicy.path === "/**" &&
          !credentials.some((rule) => isDeepStrictEqual(injectionRequestMatch(rule), request)),
      )
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Actions downloads require an admitted repository job request.",
      );
    }
    return false;
  }
  const byHost = new Map(saved.map((request) => [request.host, request]));
  if (
    credentials.length ||
    saved.length !== hosts.size ||
    !githubActionsDownloadRequests().every((request) =>
      isDeepStrictEqual(byHost.get(request.host), request),
    )
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "The saved Actions download grant is incomplete or overlaps a credential.",
    );
  }
  return true;
}

export function isDownloadTarget(route: { host: string; port: number }): boolean {
  return route.port === 443 && hosts.has(route.host.toLowerCase());
}

export function downloadRule() {
  return {
    name: downloadRuleName,
    binaries: [{ path: ANY_EXECUTABLE }],
    endpoints: githubActionsStorageHosts.map((host) => ({
      host,
      ports: [443],
      path: "/**",
      protocol: "rest",
      enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
      rules: [{ allow: { method: "GET", path: "/**" } }],
      // OpenShell also accepts HEAD for a GET rule unless explicitly denied.
      deny_rules: [{ method: "HEAD", path: "/**" }],
    })),
  };
}

export function assertNoDownloadOverlap(networks: Record<string, unknown>): void {
  if (
    githubActionsStorageHosts.some((host) =>
      openShellNetworkRouteMayOverlap(networks, { host, port: 443 }),
    )
  ) {
    throw new SandboxNetworkPolicyConflictError(
      "Another Sandbox rule permits access to an Actions download host.",
    );
  }
}

export function removeDownloads(networks: Record<string, unknown>): void {
  if (
    Object.hasOwn(networks, downloadRuleName) &&
    !sameOpenShellPolicy(networks[downloadRuleName], downloadRule())
  ) {
    throw new SandboxNetworkPolicyConflictError(
      "The stored Actions download rule differs from the revision.",
    );
  }
  delete networks[downloadRuleName];
  assertNoDownloadOverlap(networks);
}
