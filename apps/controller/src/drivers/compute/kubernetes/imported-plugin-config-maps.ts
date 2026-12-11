import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { V1Volume } from "@kubernetes/client-node";
import type { ImportedPluginDelivery, ImportedPluginPayload } from "./imported-plugin-delivery.ts";
import { importedPluginDeployment } from "./imported-plugin-skills.ts";

// Each 768 KiB base64 slice fits one immutable ConfigMap. Split on a quartet
// boundary so the Gateway can also decode each file independently.
const CHUNK_LENGTH = 768 * 1024;

function projectArchive(prefix: string, volumeName: string, archive: string) {
  const configMaps = [];
  for (let offset = 0; offset < archive.length; offset += CHUNK_LENGTH) {
    configMaps.push({
      name: prefix + "-" + configMaps.length,
      data: { content: archive.slice(offset, offset + CHUNK_LENGTH) },
    });
  }
  const volume: V1Volume = {
    name: volumeName,
    projected: {
      sources: configMaps.map(({ name }, index) => ({
        configMap: { name, items: [{ key: "content", path: "chunk-" + index }] },
      })),
    },
  };
  return { configMaps, volume };
}

export function configMapPluginDelivery(
  name: string,
  payload: ImportedPluginPayload,
): ImportedPluginDelivery {
  if (payload.kind === "openclaw") {
    const { pins, bytes } = payload;
    const { configMaps, volume } = projectArchive(
      name,
      "imported-plugin-source",
      bytes.toString("base64"),
    );
    return {
      target: "gateway",
      configMaps,
      pod: (image) => importedPluginDeployment(pins, volume, image),
    };
  }

  const files = JSON.stringify(payload.files);
  if (Buffer.byteLength(files) > 16 * 1024 * 1024) {
    throw new Error("The selected Codex plugin files exceed the 16 MiB delivery limit.");
  }
  const archive = gzipSync(files).toString("base64");
  const nativePluginArchiveSha256 = createHash("sha256").update(archive).digest("hex");
  const { configMaps, volume } = projectArchive(name + "-codex", "codex-plugin-source", archive);
  return {
    target: "agent",
    configMaps,
    pod: () => ({
      volumes: [volume],
      volumeMounts: [
        { name: volume.name, mountPath: "/var/run/oce-codex-plugins", readOnly: true },
      ],
      initContainers: [],
    }),
    // A provider-owned Harness receives the same bytes in its bounded runtime file.
    nativeInput: (destination) =>
      destination === "sandbox"
        ? { nativePluginArchiveSha256, nativePluginArchive: archive }
        : { nativePluginArchiveSha256, nativePluginChunks: configMaps.length },
  };
}
