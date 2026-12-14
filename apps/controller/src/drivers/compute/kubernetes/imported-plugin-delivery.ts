import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { V1Container, V1Volume, V1VolumeMount } from "@kubernetes/client-node";
import {
  canonicalPluginPackageContent,
  pluginReleaseSummary,
  type ComputeRevisionContext,
} from "@openclaw-enterprise/contracts";
import { validateImportedSkillSize } from "../../plugin/imported-skill-size.ts";
import type { deploymentForRevision } from "../../plugin/managed-catalog.ts";
import { pluginRuntimeConfigMapData, type PluginRuntimeSpec } from "../plugin-runtime.ts";
import type { NativePluginInput } from "./codex-imported-plugins-runtime.ts";
import { ConfigurationFailure } from "./failures.ts";
import { codexMarketplaceFiles } from "./codex-local-marketplace.ts";
import { configMapPluginDelivery } from "./imported-plugin-config-maps.ts";

export interface PluginRuntimeSnapshot {
  readonly name: string;
  readonly runtime: PluginRuntimeSpec;
  readonly deployment?: ReturnType<typeof deploymentForRevision>;
  readonly delivery?: ImportedPluginDelivery;
}

// The Gateway init container re-verifies the complete packages against the admitted pins.
interface OpenClawPluginPayload {
  readonly kind: "openclaw";
  readonly pins: readonly (readonly [string, string])[];
  readonly bytes: Buffer;
}

// Codex installs a local marketplace containing only the selected skills and MCP tools.
interface CodexMarketplacePayload extends ReturnType<typeof codexMarketplaceFiles> {
  readonly kind: "codex";
}

export type ImportedPluginPayload = OpenClawPluginPayload | CodexMarketplacePayload;

// Compute owns resource lifecycle. Delivery owns how a revision's approved content
// reaches its consumer. An image-backed Pod can supply volumes with no extra ConfigMaps.
type ImportedPluginDelivery = Partial<Record<"gateway" | "agent", ImportedPluginProjection>>;

export interface ImportedPluginProjection {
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
    snapshot.delivery?.agent?.nativeInput?.(destination),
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
  const plans = runtime.kind === "codex" ? runtime.nativePlugins : undefined;
  if (!ids.length && !plans?.length) {
    return snapshot;
  }
  const releases = ids.length ? await context?.loadImportedPluginReleases?.() : {};
  const invalidPins = "The imported plugin material does not match the admitted release pins.";
  if (!releases || Object.keys(releases).length !== ids.length) {
    throw new ConfigurationFailure(invalidPins);
  }
  // Verify the bytes loaded by the worker against the revision before rendering either format.
  const packages = ids.map((id) => {
    const release = releases[id];
    const pin = admitted[id]!;
    if (
      !release ||
      pin.id !== id ||
      !isDeepStrictEqual(pin, pluginReleaseSummary(release)) ||
      createHash("sha256").update(canonicalPluginPackageContent(release)).digest("hex") !==
        pin.digest
    ) {
      throw new ConfigurationFailure(invalidPins);
    }
    return release;
  });
  try {
    if (snapshot.deployment) {
      validateImportedSkillSize(snapshot.deployment.importedSkillBytes);
    }
    const payload: ImportedPluginPayload = plans
      ? { kind: "codex", ...codexMarketplaceFiles(releases, plans) }
      : {
          kind: "openclaw",
          pins: ids.map((id) => [id, admitted[id]!.digest] as const),
          bytes: Buffer.from(JSON.stringify(packages)),
        };
    return { ...snapshot, delivery: configMapPluginDelivery(name, payload) };
  } catch (error) {
    throw new ConfigurationFailure(
      error instanceof Error ? error.message : "Invalid imported plugin release.",
    );
  }
}
