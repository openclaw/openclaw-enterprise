import type { GitHubRepositoryRequestScope } from "../../repo/github/access/registry.ts";
import type { OpenShellSandboxDriver } from "./driver.ts";

export function openShellRepositoryRequestScope(
  sandbox: OpenShellSandboxDriver,
  enforceAdmissionOptOut = true,
): GitHubRepositoryRequestScope {
  return {
    git: { binary: "/**" },
    api: {
      publication: { binary: "/**" },
      read: { binary: "/**" },
      metadata: { binary: "/usr/bin/curl" },
    },
    writeSubtrees: sandbox.supportsRepositoryWriteSubtrees,
    downloads:
      !enforceAdmissionOptOut || sandbox.deploymentNetworkGrantsEnabled ? "binary" : undefined,
  };
}
