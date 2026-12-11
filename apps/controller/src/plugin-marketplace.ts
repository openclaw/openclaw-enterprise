import { fetchGithubMarketplace } from "./drivers/plugin/github-marketplace.ts";
import { listPluginMarketplaceEntries } from "./drivers/plugin/import-package.ts";

export type FetchGithubMarketplace = typeof fetchGithubMarketplace;
type Source = Parameters<FetchGithubMarketplace>[0];

/** Resolve public sources before OCC inspects the resulting package with its selected Driver. */
export function createPluginMarketplace(
  fetchSnapshot: FetchGithubMarketplace = fetchGithubMarketplace,
) {
  return {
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
