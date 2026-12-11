import {
  PluginPackageInspectionError,
  type InspectPluginPackageBody,
  type PluginDirectory,
  type PluginReleaseDetails,
} from "@openclaw-enterprise/contracts";
import {
  decodePluginArchive,
  ScopeViolationError,
  type OpenClawController,
} from "@openclaw-enterprise/occ";
import { managedInstalls } from "./drivers/plugin/managed-catalog.ts";
import {
  fetchGithubMarketplace,
  fetchGithubMarketplaceBatch,
  repositorySource,
} from "./drivers/plugin/github-marketplace.ts";
import {
  listPluginMarketplaceEntries,
  prepareMarketplaceArchive,
  readSkillDocument,
} from "./drivers/plugin/import-package.ts";

export type FetchGithubMarketplace = typeof fetchGithubMarketplace;
export type FetchGithubMarketplaceBatch = typeof fetchGithubMarketplaceBatch;
type Source = Parameters<FetchGithubMarketplace>[0];
type Directory = Awaited<ReturnType<OpenClawController["listPluginReleases"]>>;

function githubSourceUrl(source: Source, commit: string) {
  return `https://github.com/${repositorySource(source).slug}/tree/${commit}`;
}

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
  logo,
  digest,
  skillNames,
  mcpServers,
}: Directory["installation"]["releases"][number]) {
  return {
    id: `occ-import:${digest}`,
    name,
    ...(version !== undefined && { version }),
    ...(description !== undefined && { description }),
    ...(logo && { logo }),
    digest,
    bundled: false,
    skillNames: [...skillNames],
    mcpServers: mcpServers.map(({ name, url }) => ({ name, url })),
  };
}

/** Resolve public sources before OCC inspects the resulting package with its selected Driver. */
export function createPluginMarketplace(
  fetchSnapshot: FetchGithubMarketplace = fetchGithubMarketplace,
  fetchBatch: FetchGithubMarketplaceBatch = fetchGithubMarketplaceBatch,
) {
  return {
    directory({ installation, namespace, hasCatalog }: Directory): PluginDirectory {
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
    details({
      release,
      pluginId,
      publicEndpoint,
    }: Awaited<ReturnType<OpenClawController["getPluginReleaseDetails"]>>): PluginReleaseDetails {
      if (!release) {
        const install = managedInstalls.find(({ id }) => id === pluginId);
        if (!install) {
          throw new ScopeViolationError("The bundled plugin is unavailable.");
        }
        return {
          skills:
            "skill" in install
              ? [{ name: install.skill, ...readSkillDocument(install.skillDocument) }]
              : [],
          mcpServers:
            "server" in install
              ? [
                  {
                    name: install.server,
                    url: install.url,
                    publicDiscovery: !!publicEndpoint(install.server),
                  },
                ]
              : [],
        };
      }
      const { presentation, skills, mcpServers } = release;
      return {
        ...(presentation && { presentation }),
        skills: skills.map(({ name, files }) => {
          const document = files.find(({ path }) => path === "SKILL.md")!;
          return {
            name,
            ...readSkillDocument(Buffer.from(document.contentBase64, "base64").toString("utf8")),
          };
        }),
        mcpServers: mcpServers.map(({ name, url }) => ({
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
      const { archive, commit } = await fetchSnapshot({ ...source, listOnly: true }, signal);
      return { commit, ...(await listPluginMarketplaceEntries(archive, "github")) };
    },
    async resolve(source: Omit<Source, "listOnly">, signal?: AbortSignal) {
      const { archive, commit } = await fetchSnapshot(source, signal);
      return { archive, commit, sourceUrl: githubSourceUrl(source, commit) };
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
      const read = await fetchBatch({ repositoryUrl, commit, marketplaceEntries }, signal);
      const sourceUrl = githubSourceUrl(source, commit);
      return async (name: string) => ({ archive: await read(name), sourceUrl });
    },
  };
}
