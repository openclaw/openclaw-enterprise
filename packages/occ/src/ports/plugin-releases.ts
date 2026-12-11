import type { InspectedPluginPackage, PluginRelease } from "@openclaw-enterprise/contracts";

export interface PluginReleaseReadRepository {
  find(namespaceId: string, digest: string): Promise<Readonly<InspectedPluginPackage> | undefined>;
  list(namespaceId: string, digests?: readonly string[]): Promise<readonly PluginRelease[]>;
}

export interface PluginReleaseRepository extends PluginReleaseReadRepository {
  publish(namespaceId: string, actorId: string, release: InspectedPluginPackage): Promise<void>;
  purgeNamespace(namespaceId: string): Promise<void>;
}
