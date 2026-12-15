import {
  pluginReleaseSummary,
  type InspectedPluginPackage,
  type PluginRelease,
  type PluginCatalogRelease,
} from "@openclaw-enterprise/contracts";

// The importer records a pinned GitHub URL only when it fetched the package itself.
function pluginSourceLabel(
  format: unknown,
  sourceUrl: unknown,
  servers: PluginRelease["mcpServers"],
) {
  if (typeof sourceUrl === "string") {
    return new URL(sourceUrl).pathname.split("/").slice(1, 3).join("/");
  }
  return format === "mcp-url" ? new URL(servers[0]!.url).hostname : "Uploaded";
}

export const PLUGIN_ARCHIVE_CONFLICT =
  "This release was already published from a different package archive.";

export const PLUGIN_ID_CONFLICT =
  "This plugin name and version already exist. To change components, unpublish the current release and import the same package again. For a different package, publish a new version.";

export function catalogRelease(
  release: PluginRelease,
  format: unknown,
  sourceUrl: unknown,
  logo?: unknown,
): PluginCatalogRelease {
  return {
    ...release,
    sourceLabel: pluginSourceLabel(format, sourceUrl, release.mcpServers),
    ...(typeof logo === "string" && { logo }),
  };
}

type Release = Readonly<InspectedPluginPackage>;

// Catalog queries read only summary. The database also checks the document digest against its key.
export function storePluginPackage(release: Release) {
  const { digest, format, archiveSha256, skills, unsupported, marketplaceEntry, presentation } =
    release;
  return {
    summary: pluginReleaseSummary(release),
    digest,
    format,
    archiveSha256,
    skills,
    unsupported,
    ...(marketplaceEntry !== undefined && { marketplaceEntry }),
    ...(presentation && { presentation }),
  };
}

export type StoredPluginPackage = ReturnType<typeof storePluginPackage>;

export function readPluginPackage(document: StoredPluginPackage): Release {
  const { summary, ...content } = document;
  const { id: _id, skills: _skills, ...metadata } = summary;
  return { ...metadata, ...content };
}

export interface PluginReleaseReadRepository {
  /** Source labels belong only to catalog results, never to revision pins. */
  list(
    namespaceId: string,
    ids?: readonly string[],
    includeSource?: boolean,
  ): Promise<readonly PluginCatalogRelease[]>;
  /** Management reads one scope. A null Namespace denotes the Installation. */
  listScope(namespaceId: string | null): Promise<readonly PluginCatalogRelease[]>;
  /** Exact-scope details include presentation metadata omitted from deployment reads. */
  findPublished(namespaceId: string | null, pluginId: string): Promise<Release | undefined>;
  /** Already admitted revisions retain access to unpublished release material. */
  findPinned(namespaceId: string, digest: string): Promise<Release | undefined>;
}

export interface PluginReleaseRepository extends PluginReleaseReadRepository {
  /** Returns false when the same archive is already published in this scope. */
  publish(
    namespaceId: string | null,
    actorId: string,
    release: InspectedPluginPackage,
  ): Promise<boolean>;
  unpublish(namespaceId: string | null, digest: string): Promise<boolean>;
  purgeNamespace(namespaceId: string): Promise<void>;
}
