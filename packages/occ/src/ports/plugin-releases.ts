import type {
  InspectedPluginPackage,
  PluginReleaseSummary as Summary,
} from "@openclaw-enterprise/contracts";

export type PluginReleaseSummary = Summary & { readonly sourceLabel: string };

// The importer records a pinned GitHub URL only when it fetched the package itself.
export function pluginSourceLabel(
  format: unknown,
  sourceUrl: unknown,
  servers: Summary["mcpServers"],
) {
  if (typeof sourceUrl === "string") {
    return new URL(sourceUrl).pathname.split("/").slice(1, 3).join("/");
  }
  return format === "mcp-url" ? new URL(servers[0]!.url).hostname : "Uploaded";
}

export const PLUGIN_ARCHIVE_CONFLICT =
  "This release was already published from a different package archive.";

type Release = Readonly<InspectedPluginPackage>;

export type PluginDirectoryRelease = Pick<
  Release,
  "name" | "version" | "description" | "digest" | "mcpServers"
> & {
  readonly sourceLabel: string;
  readonly skillNames: readonly string[];
  readonly logo?: string;
};

export interface PluginReleaseReadRepository {
  /** Active releases visible in this Namespace, including Installation publications. */
  find(namespaceId: string, digest: string): Promise<Release | undefined>;
  list(namespaceId: string, digest?: string): Promise<readonly PluginReleaseSummary[]>;
  /** Management reads one scope. A null Namespace denotes the Installation. */
  listScope(namespaceId: string | null): Promise<readonly PluginDirectoryRelease[]>;
  /** Exact-scope details include presentation metadata omitted from deployment reads. */
  findPublished(namespaceId: string | null, digest: string): Promise<Release | undefined>;
  /** Already admitted revisions retain access to unpublished release material. */
  findPinned(namespaceId: string, digest: string): Promise<Release | undefined>;
}

export interface PluginReleaseRepository extends PluginReleaseReadRepository {
  publish(
    namespaceId: string | null,
    actorId: string,
    release: InspectedPluginPackage,
  ): Promise<void>;
  unpublish(namespaceId: string | null, digest: string): Promise<boolean>;
  purgeNamespace(namespaceId: string): Promise<void>;
}
