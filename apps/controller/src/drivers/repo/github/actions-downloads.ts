import type { SandboxDeploymentNetworkGrant } from "@openclaw-enterprise/contracts";

// Each revision freezes its admitted inventory; updates must not expand saved grants.
const STORAGE_SHARD_RANGES = [
  [0, 19],
  [30, 49],
  [100, 199],
] as const;

const destinations = Object.freeze(
  [
    "results-receiver.actions.githubusercontent.com",
    ...STORAGE_SHARD_RANGES.flatMap(([first, last]) =>
      Array.from(
        { length: last - first + 1 },
        (_, index) => `productionresultssa${first + index}.blob.core.windows.net`,
      ),
    ),
  ].map((host) => Object.freeze({ host, port: 443 })),
);

export const GITHUB_ACTIONS_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set(
  destinations.map(({ host }) => host),
);

export function githubActionsDownloadGrants(
  subject: "binary" | "agent",
): readonly SandboxDeploymentNetworkGrant[] {
  return destinations.map(({ host, port }, index) => ({
    id: `github-actions-download-${index}`,
    binary: subject === "agent" ? "/**" : "/usr/local/bin/gh",
    ...(subject === "agent" && { subject }),
    host,
    ports: [{ from: port, to: port }],
    bindingRef: "repository",
    requestPolicy: { type: "http", method: "GET", path: "/**" },
  }));
}
