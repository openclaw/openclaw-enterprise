import type { PluginDirectory, PluginReleaseSummary } from "@openclaw-enterprise/contracts";
import type { OpenClawController } from "@openclaw-enterprise/occ";
import { managedInstalls } from "./drivers/plugin/managed-catalog.ts";
import { fetchGithubMarketplace } from "./drivers/plugin/github-marketplace.ts";
import { listPluginMarketplaceEntries } from "./drivers/plugin/import-package.ts";

export type FetchGithubMarketplace = typeof fetchGithubMarketplace;
type Source = Parameters<FetchGithubMarketplace>[0];

// Project only the parts of the manifest shown in the directory.
const bundled = managedInstalls.map((install) => ({
  id: install.id,
  name: install.entry.name,
  description: install.entry.description,
  bundled: true,
  version: install.version,
  skillNames: "skill" in install ? [install.skill] : [],
  mcpServers: "server" in install ? [{ name: install.server, url: install.url }] : [],
}));

function published({
  name,
  version,
  description,
  digest,
  skillNames,
  mcpServers,
}: PluginReleaseSummary) {
  return {
    id: `occ-import:${digest}`,
    name,
    ...(version !== undefined && { version }),
    ...(description !== undefined && { description }),
    digest,
    bundled: false,
    skillNames: [...skillNames],
    mcpServers: mcpServers.map(({ name, url }) => ({ name, url })),
  };
}

/** Resolve public sources before OCC inspects the resulting package with its selected Driver. */
export function createPluginMarketplace(
  fetchSnapshot: FetchGithubMarketplace = fetchGithubMarketplace,
) {
  return {
    directory({
      installation,
      namespace,
      hasCatalog,
    }: Awaited<ReturnType<OpenClawController["listPluginReleases"]>>): PluginDirectory {
      const shared = {
        canPublish: installation.canPublish,
        plugins: [...(hasCatalog ? bundled : []), ...installation.releases.map(published)],
      };
      if (!namespace) {
        return shared;
      }
      return {
        canPublish: namespace.canPublish,
        plugins: namespace.releases.map(published),
        installation: shared,
      };
    },
    async list(source: Pick<Source, "repositoryUrl" | "ref">, signal?: AbortSignal) {
      const { archive, commit } = await fetchSnapshot({ ...source, listOnly: true }, signal);
      return { commit, entries: await listPluginMarketplaceEntries(archive) };
    },
    async resolve(source: Omit<Source, "listOnly">, signal?: AbortSignal) {
      const { archive, commit } = await fetchSnapshot(source, signal);
      return { archive, commit };
    },
  };
}
