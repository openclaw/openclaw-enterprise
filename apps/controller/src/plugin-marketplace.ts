import {
  PluginPackageInspectionError,
  type InspectPluginPackageBody,
  type PluginDirectory,
  type PluginCatalogRelease,
  type PluginReleaseDetails,
} from "@openclaw-enterprise/contracts";
import {
  decodePluginArchive,
  ScopeViolationError,
  type OpenClawController,
} from "@openclaw-enterprise/occ";
import { bundledReleases, bundledById, bundledImage } from "./drivers/plugin/managed-catalog.ts";
import { fetchGithubMarketplace } from "./drivers/plugin/github-marketplace.ts";
import {
  listPluginMarketplaceEntries,
  prepareMarketplaceArchive,
  readSkillDocument,
} from "./drivers/plugin/import-package.ts";

export type FetchGithubMarketplace = typeof fetchGithubMarketplace;
type Source = Parameters<FetchGithubMarketplace>[0];
type Directory = Awaited<ReturnType<OpenClawController["listPluginReleases"]>>;

function directoryEntry(release: PluginCatalogRelease) {
  const { id, name, version, description, sourceLabel, logo, skills, mcpServers } = release;
  const bundled = bundledById.has(id);
  return {
    id,
    name: release.displayName ?? name,
    bundled,
    ...(!bundled && { digest: release.digest }),
    ...(version !== undefined && { version }),
    ...(description !== undefined && { description }),
    ...(sourceLabel && { sourceLabel }),
    ...(logo && { logo }),
    skillNames: skills.map((skill) => skill.name),
    mcpServers: mcpServers.map(({ name, url }) => ({ name, url })),
  };
}

/** Resolve public sources before OCC inspects the resulting package with its selected Driver. */
export function createPluginMarketplace(
  fetchSnapshot: FetchGithubMarketplace = fetchGithubMarketplace,
) {
  return {
    directory({ installation, namespace, hasCatalog }: Directory): PluginDirectory {
      const shared = {
        canPublish: installation.canPublish,
        canUnpublish: installation.canUnpublish,
        plugins: [...(hasCatalog ? bundledReleases : []), ...installation.releases].map(
          directoryEntry,
        ),
      };
      if (!namespace) {
        return shared;
      }
      return {
        canPublish: namespace.canPublish,
        canUnpublish: namespace.canUnpublish,
        plugins: namespace.releases.map(directoryEntry),
        installation: shared,
      };
    },
    details({
      release,
      pluginId,
      publicEndpoint,
    }: Awaited<ReturnType<OpenClawController["getPluginReleaseDetails"]>>): PluginReleaseDetails {
      const plugin = release ?? bundledById.get(pluginId);
      if (!plugin) {
        throw new ScopeViolationError("The plugin is unavailable.");
      }
      const image = bundledImage(pluginId);
      const skills =
        image && "skill" in image
          ? [{ name: image.skill, ...readSkillDocument(image.skillDocument) }]
          : (release?.skills.map(({ name, files }) => {
              const document = files.find(({ path }) => path === "SKILL.md")!;
              return {
                name,
                ...readSkillDocument(
                  Buffer.from(document.contentBase64, "base64").toString("utf8"),
                ),
              };
            }) ?? []);
      return {
        ...(release?.presentation && { presentation: release.presentation }),
        skills,
        mcpServers: plugin.mcpServers.map(({ name, url }) => ({
          name,
          url,
          publicDiscovery: !!publicEndpoint(name),
        })),
      };
    },
    async list(
      source: Pick<Source, "repositoryUrl" | "ref"> | { archiveBase64: string },
      signal?: AbortSignal,
    ) {
      if ("archiveBase64" in source) {
        return listPluginMarketplaceEntries(decodePluginArchive(source.archiveBase64));
      }
      const { archive, commit, repositoryUrl } = await fetchSnapshot(
        { ...source, listOnly: true },
        signal,
      );
      return {
        commit,
        repositoryUrl,
        ...(await listPluginMarketplaceEntries(await archive(), "github")),
      };
    },
    async resolve(
      source: Omit<Source, "listOnly" | "marketplaceEntries"> & { marketplaceEntry?: string },
      signal?: AbortSignal,
    ) {
      const { marketplaceEntry, ...repository } = source;
      const { archive, commit, sourceUrl, repositoryUrl } = await fetchSnapshot(
        {
          ...repository,
          ...(marketplaceEntry && { marketplaceEntries: [marketplaceEntry] }),
        },
        signal,
      );
      return { archive: await archive(marketplaceEntry), commit, sourceUrl, repositoryUrl };
    },
    async resolveBatch(
      source: Extract<InspectPluginPackageBody, { selections: unknown }>,
      signal?: AbortSignal,
    ) {
      const marketplaceEntries = source.selections.map(({ marketplaceEntry }) => marketplaceEntry);
      if (new Set(marketplaceEntries).size !== marketplaceEntries.length) {
        throw new PluginPackageInspectionError("Select each marketplace entry only once.");
      }
      if ("archiveBase64" in source) {
        const archive = await prepareMarketplaceArchive(decodePluginArchive(source.archiveBase64));
        return () => ({ archive });
      }
      const { repositoryUrl, commit } = source;
      const { archive, sourceUrl } = await fetchSnapshot(
        { repositoryUrl, commit, marketplaceEntries },
        signal,
      );
      return async (name: string) => ({ archive: await archive(name), sourceUrl });
    },
  };
}
