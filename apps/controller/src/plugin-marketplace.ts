import type {
  PluginDirectory,
  PluginReleaseDetails,
  PluginReleaseSummary,
} from "@openclaw-enterprise/contracts";
import { ScopeViolationError, type OpenClawController } from "@openclaw-enterprise/occ";
import { managedInstalls } from "./drivers/plugin/managed-catalog.ts";
import { fetchGithubMarketplace, repositorySource } from "./drivers/plugin/github-marketplace.ts";
import {
  listPluginMarketplaceEntries,
  readSkillDocument,
} from "./drivers/plugin/import-package.ts";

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
    async list(source: Pick<Source, "repositoryUrl" | "ref">, signal?: AbortSignal) {
      const { archive, commit } = await fetchSnapshot({ ...source, listOnly: true }, signal);
      return { commit, entries: await listPluginMarketplaceEntries(archive) };
    },
    async resolve(source: Omit<Source, "listOnly">, signal?: AbortSignal) {
      const { archive, commit } = await fetchSnapshot(source, signal);
      const { slug } = repositorySource(source);
      return { archive, commit, sourceUrl: `https://github.com/${slug}/tree/${commit}` };
    },
  };
}
