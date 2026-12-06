import {
  ANY_EXECUTABLE,
  type DeploymentRequestMatch,
  type RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { SandboxNetworkPolicyConflictError } from "@openclaw-enterprise/occ";

import { openShellNetworkRouteMayOverlap, sameOpenShellPolicy } from "./policy.ts";

/**
 * Credential-free metadata request. It keeps its executable because admission adds it only
 * when the Installation's Sandbox network ceiling allows that executable.
 */
export function openShellRepositoryMetadataRequest(repository: string) {
  return {
    binary: "/usr/bin/curl",
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "GET", path: `/repos/${repository}` },
  } satisfies DeploymentRequestMatch;
}

function gitServiceRules(root: string, service: "git-upload-pack" | "git-receive-pack") {
  return [
    {
      allow: {
        method: "GET",
        path: `${root}/info/refs`,
        query: { service: { glob: service } },
      },
    },
    { allow: { method: "POST", path: `${root}/${service}` } },
  ];
}

export function openShellGitServiceRules({ repository, access }: RepositoryNetworkGrant) {
  const root = `/${repository}.git`;
  const reads = gitServiceRules(root, "git-upload-pack");
  return access === "write" ? [...reads, ...gitServiceRules(root, "git-receive-pack")] : reads;
}

export const PUBLIC_GIT_READ_RULE_NAME = "oce-public-git-reads";

/** Network access only. Keep the Provider bound to the exact managed repository paths. */
export function publicGitReadRule() {
  return {
    name: PUBLIC_GIT_READ_RULE_NAME,
    binaries: [{ path: ANY_EXECUTABLE }],
    endpoints: [
      {
        host: "github.com",
        ports: [443],
        protocol: "rest",
        enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        rules: gitServiceRules("/*/*", "git-upload-pack"),
      },
    ],
  };
}

export function isPublicGitReadRule(name: string, rule: unknown): boolean {
  return name === PUBLIC_GIT_READ_RULE_NAME && sameOpenShellPolicy(rule, publicGitReadRule());
}

export function hasPublicGitReads(network: Readonly<Record<string, unknown>> | undefined): boolean {
  const rule = network?.[PUBLIC_GIT_READ_RULE_NAME];
  return rule !== undefined && isPublicGitReadRule(PUBLIC_GIT_READ_RULE_NAME, rule);
}

/** Check the base policy before the Proxy adds its exact managed repository routes. */
export function assertPublicGitReads(
  defaults: Readonly<Record<string, unknown>> | undefined,
  network: Readonly<Record<string, unknown>> | undefined,
): boolean {
  const admitted = hasPublicGitReads(defaults);
  // An older operator rule can have this name without granting public Git reads.
  if (
    admitted !== hasPublicGitReads(network) ||
    (admitted &&
      openShellNetworkRouteMayOverlap(network, { host: "github.com", port: 443 }, [
        PUBLIC_GIT_READ_RULE_NAME,
      ]))
  ) {
    throw new SandboxNetworkPolicyConflictError(
      "OpenShell requires the exact admitted public Git read rule without overlapping routes.",
    );
  }
  return admitted;
}
