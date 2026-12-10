import type { SandboxDeploymentNetworkGrant } from "@openclaw-enterprise/contracts";
import type { GitHubWholeWorkloadCaller } from "./access/registry.ts";

// Revisions retain their saved grants; recovery checks containment without expanding them.
// Prefix ownership is unverified and includes accounts beyond the former numbered inventory.
const destinations = Object.freeze([
  { host: "results-receiver.actions.githubusercontent.com", port: 443 },
  { host: "productionresultssa*.blob.core.windows.net", port: 443 },
]);

export const GITHUB_ACTIONS_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set(
  destinations.map(({ host }) => host),
);

export function githubActionsDownloadGrants(
  caller: GitHubWholeWorkloadCaller,
): readonly SandboxDeploymentNetworkGrant[] {
  return destinations.map(({ host, port }, index) => ({
    id: `github-actions-download-${index}`,
    binary: "/**",
    ...(caller.subject === "agent" && { subject: caller.subject }),
    host,
    ports: [{ from: port, to: port }],
    bindingRef: "repository",
    requestPolicy: { type: "http", method: "GET", path: "/**" },
  }));
}
