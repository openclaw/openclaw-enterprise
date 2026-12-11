import type { InspectedPluginPackage, PluginReleaseSummary } from "@openclaw-enterprise/contracts";

export type { PluginReleaseSummary };

export const PLUGIN_ARCHIVE_CONFLICT =
  "This release was already published from a different package archive.";

type Release = Readonly<InspectedPluginPackage>;

export type PluginDirectoryRelease = Pick<
  Release,
  "name" | "version" | "description" | "digest" | "mcpServers"
> & {
  readonly skillNames: readonly string[];
  readonly logo?: string;
};

export interface PluginReleaseReadRepository {
  /** Active releases visible in this Namespace, including Installation publications. */
  find(namespaceId: string, digest: string): Promise<Release | undefined>;
  list(namespaceId: string): Promise<readonly PluginReleaseSummary[]>;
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
