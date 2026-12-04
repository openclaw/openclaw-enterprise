import type {
  DeploymentRequestMatch,
  RepositoryNetworkGrant,
} from "@openclaw-enterprise/contracts";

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

export function openShellGitServiceRules({ repository, access }: RepositoryNetworkGrant) {
  const root = `/${repository}.git`;
  const services =
    access === "write" ? ["git-upload-pack", "git-receive-pack"] : ["git-upload-pack"];
  return services.flatMap((service) => [
    {
      allow: {
        method: "GET",
        path: `${root}/info/refs`,
        query: { service: { glob: service } },
      },
    },
    { allow: { method: "POST", path: `${root}/${service}` } },
  ]);
}
