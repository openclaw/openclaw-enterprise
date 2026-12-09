import { isDeepStrictEqual } from "node:util";
import type { V1Container, V1Volume, V1VolumeMount } from "@kubernetes/client-node";
import { importedPluginDigest, type ComputeRevisionContext } from "@openclaw-enterprise/contracts";
import { pluginRuntimeConfigMapData, type PluginRuntimeSpec } from "../plugin-runtime.ts";
import type { NativePluginInput } from "./codex-imported-plugins-runtime.ts";
import { ConfigurationFailure } from "./failures.ts";
import { importedCodexPluginFiles } from "./imported-codex-plugins.ts";
import { openClawPluginPayload } from "./imported-plugin-skills.ts";
import { configMapPluginDelivery } from "./imported-plugin-config-maps.ts";

export interface PluginRuntimeSnapshot {
  readonly name: string;
  readonly runtime: PluginRuntimeSpec;
  readonly delivery?: ImportedPluginDelivery;
}

// The transport receives only prepared content. Keep Agent policy and credential
// resolution outside the storage format.
export type ImportedPluginPayload =
  | { kind: "openclaw"; ids: readonly string[]; bytes: Buffer }
  | { kind: "codex"; files: Readonly<Record<string, string>> };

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
  const admitted = snapshot?.runtime.importedReleases;
  if (!snapshot || !admitted || Object.keys(admitted).length === 0) {
    return snapshot;
  }
  const releases = await context?.loadImportedPluginReleases?.();
  if (
    !releases ||
    Object.keys(releases).length !== Object.keys(admitted).length ||
    !Object.entries(admitted).every(([id, pin]) => {
      const release = releases[id];
      return (
        release !== undefined &&
        release.digest === importedPluginDigest(id) &&
        pin.digest === release.digest &&
        pin.name === release.name &&
        isDeepStrictEqual(pin.mcpServers, release.mcpServers)
      );
    })
  ) {
    throw new ConfigurationFailure(
      "The imported plugin material does not match the admitted release pins.",
    );
  }
  try {
    const { name, runtime } = snapshot;
    const payload: ImportedPluginPayload =
      runtime.kind === "openclaw"
        ? { kind: "openclaw", ...openClawPluginPayload(releases) }
        : {
            kind: "codex",
            files: importedCodexPluginFiles(releases, runtime.importedSelections ?? {}),
          };
    return { ...snapshot, delivery: configMapPluginDelivery(name, payload) };
  } catch (error) {
    throw new ConfigurationFailure(
      error instanceof Error ? error.message : "Invalid imported plugin release.",
    );
  }
}
