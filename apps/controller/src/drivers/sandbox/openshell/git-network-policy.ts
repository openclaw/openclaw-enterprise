import type { RepositoryNetworkGrant } from "@openclaw-enterprise/contracts";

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
