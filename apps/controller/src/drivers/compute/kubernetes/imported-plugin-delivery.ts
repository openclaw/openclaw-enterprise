import { isDeepStrictEqual } from "node:util";
import type { V1Container, V1Volume, V1VolumeMount } from "@kubernetes/client-node";
import { importedPluginDigest, type ComputeRevisionContext } from "@openclaw-enterprise/contracts";
import { verifiedPluginPackages } from "./imported-plugin-skills.ts";
import { pluginRuntimeConfigMapData, type PluginRuntimeSpec } from "../plugin-runtime.ts";
import type { NativePluginInput } from "./codex-imported-plugins-runtime.ts";
import { ConfigurationFailure } from "./failures.ts";
import { codexMarketplaceFiles } from "./codex-local-marketplace.ts";
import { configMapPluginDelivery } from "./imported-plugin-config-maps.ts";

export interface PluginRuntimeSnapshot {
  readonly name: string;
  readonly runtime: PluginRuntimeSpec;
  readonly delivery?: ImportedPluginDelivery;
}

// The Gateway init container re-verifies the complete packages against the admitted IDs.
interface OpenClawPluginPayload {
  readonly kind: "openclaw";
  readonly ids: readonly string[];
  readonly bytes: Buffer;
}

// Codex installs a local marketplace containing only the selected skills and MCP tools.
interface CodexMarketplacePayload {
  readonly kind: "codex";
  readonly files: Readonly<Record<string, string>>;
}

export type ImportedPluginPayload = OpenClawPluginPayload | CodexMarketplacePayload;

// Compute owns resource lifecycle. Delivery owns how a revision's approved content
// reaches its consumer. An image-backed Pod can supply volumes with no extra ConfigMaps.
export interface ImportedPluginDelivery {
  readonly target: "gateway" | "agent";
  readonly configMaps: readonly { name: string; data: Record<string, string> }[];
  pod(image: string): {
    volumes: V1Volume[];
    volumeMounts: V1VolumeMount[];
    initContainers: V1Container[];
  };
  nativeInput?(destination: "pod" | "sandbox"): NativePluginInput;
}

export function pluginRuntimeFiles(
  snapshot: PluginRuntimeSnapshot,
  destination: "pod" | "sandbox",
) {
  return pluginRuntimeConfigMapData(
    snapshot.runtime,
    snapshot.delivery?.nativeInput?.(destination),
  );
}

export async function withImportedPluginMaterial(
  snapshot: PluginRuntimeSnapshot | undefined,
  context: Pick<ComputeRevisionContext, "loadImportedPluginReleases"> | undefined,
): Promise<PluginRuntimeSnapshot | undefined> {
  if (!snapshot) {
    return snapshot;
  }
  const { name, runtime } = snapshot;
  const admitted = runtime.importedReleases ?? {};
  const ids = Object.keys(admitted).sort();
  const plans = runtime.kind === "codex" ? (runtime.nativePlugins ?? []) : undefined;
  if (!ids.length && !plans?.length) {
    return snapshot;
  }
  // Bundled MCP definitions are already verified by the Driver. Only imports
  // load additional material, even when both share one local marketplace.
  const imports = plans?.filter(({ id }) => importedPluginDigest(id));
  const releases = ids.length ? await context?.loadImportedPluginReleases?.() : {};
  const invalidPins = "The imported plugin material does not match the admitted release pins.";
  if (
    !releases ||
    Object.keys(releases).length !== ids.length ||
    (imports && imports.length !== ids.length)
  ) {
    throw new ConfigurationFailure(invalidPins);
  }
  for (const [index, id] of ids.entries()) {
    const pin = admitted[id]!;
    const release = releases[id];
    if (
      !release ||
      release.digest !== importedPluginDigest(id) ||
      pin.digest !== release.digest ||
      pin.name !== release.name ||
      !isDeepStrictEqual(pin.mcpServers, release.mcpServers) ||
      (imports && (imports[index]?.id !== id || imports[index]?.descriptor.digest !== pin.digest))
    ) {
      throw new ConfigurationFailure(invalidPins);
    }
  }
  try {
    const packages = verifiedPluginPackages(ids, releases);
    const payload: ImportedPluginPayload = plans
      ? { kind: "codex", files: codexMarketplaceFiles(releases, plans) }
      : { kind: "openclaw", ids, bytes: Buffer.from(JSON.stringify(packages)) };
    return { ...snapshot, delivery: configMapPluginDelivery(name, payload) };
  } catch (error) {
    throw new ConfigurationFailure(
      error instanceof Error ? error.message : "Invalid imported plugin release.",
    );
  }
}
