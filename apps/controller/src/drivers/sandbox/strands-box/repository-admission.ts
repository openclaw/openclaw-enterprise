import type { GitHubRepositoryRequestScope } from "../../repo/github/access/registry.ts";
import type { StrandsBoxSandboxDriver } from "./driver.ts";

export function hasGitHubApiEndpoint(sandbox: StrandsBoxSandboxDriver): boolean {
  return sandbox.configuredNetworkEndpoints.some(
    ({ host, ports }) => host === "api.github.com" && ports.includes(443),
  );
}

export function strandsBoxRepositoryRequestScope(
  sandbox: StrandsBoxSandboxDriver,
  enforceAdmissionOptOut = true,
): GitHubRepositoryRequestScope | undefined {
  const grant = sandbox.agentResponsesGrant;
  if (!grant?.allowRepositoryAccess) {
    return undefined;
  }
  const subject = { subject: "agent" } as const;
  return {
    git: subject,
    api: hasGitHubApiEndpoint(sandbox)
      ? { publication: subject, read: subject, metadata: subject }
      : undefined,
    downloads:
      sandbox.networkEgressMode === "public-https-443" &&
      (!enforceAdmissionOptOut || grant.allowActionsDownloads)
        ? "agent"
        : undefined,
  };
}
