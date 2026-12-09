import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { V1Volume, V1VolumeMount } from "@kubernetes/client-node";

const CHUNK_LENGTH = 768 * 1024;
export const CODEX_PLUGIN_INPUT = "/var/run/oce-codex-plugins";

// The provider file and the projected ConfigMaps carry exactly the same sanitized
// bytes. Neither path needs a GitHub token, registry, or access to the publisher.
export function codexPluginMaterial(snapshotName: string, files: Readonly<Record<string, string>>) {
  const payload = JSON.stringify(files);
  if (Buffer.byteLength(payload) > 16 * 1024 * 1024) {
    throw new Error("The selected Codex plugin files exceed the 16 MiB delivery limit.");
  }
  const archive = gzipSync(payload).toString("base64");
  const chunks = [];
  for (let offset = 0; offset < archive.length; offset += CHUNK_LENGTH) {
    chunks.push({
      name: `${snapshotName}-codex-${chunks.length}`,
      content: archive.slice(offset, offset + CHUNK_LENGTH),
    });
  }
  return {
    chunks,
    sha256: createHash("sha256").update(archive).digest("hex"),
  };
}

export type CodexPluginMaterial = ReturnType<typeof codexPluginMaterial>;

export function codexPluginDelivery(material: CodexPluginMaterial, inline: boolean) {
  return {
    nativePluginArchiveSha256: material.sha256,
    ...(inline
      ? { nativePluginArchive: material.chunks.map(({ content }) => content).join("") }
      : { nativePluginChunks: material.chunks.length }),
  };
}

export function codexPluginProjection(material: CodexPluginMaterial) {
  const name = "codex-plugin-source";
  const volume: V1Volume = {
    name,
    projected: {
      sources: material.chunks.map(({ name }, index) => ({
        configMap: { name, items: [{ key: "content", path: `chunk-${index}` }] },
      })),
    },
  };
  const mount: V1VolumeMount = { name, mountPath: CODEX_PLUGIN_INPUT, readOnly: true };
  return { volume, mount };
}
