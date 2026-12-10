import type { InspectedPluginPackage, PluginCatalogRelease } from "@openclaw-enterprise/contracts";

export type PluginReleaseSummary = PluginCatalogRelease;

export interface PluginReleaseReadRepository {
  find(namespaceId: string, digest: string): Promise<Readonly<InspectedPluginPackage> | undefined>;
  list(
    namespaceId: string,
    options?: { readonly codexCompatibleOnly?: boolean },
  ): Promise<readonly PluginReleaseSummary[]>;
}

export interface PluginReleaseRepository extends PluginReleaseReadRepository {
  publish(namespaceId: string, actorId: string, release: InspectedPluginPackage): Promise<void>;
  purgeNamespace(namespaceId: string): Promise<void>;
}
