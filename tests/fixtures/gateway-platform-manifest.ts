import { createHash } from "node:crypto";

/** A digest-bound local image for an Installation that cannot query a registry. */
export function offlineGatewayImages() {
  const config = JSON.stringify({
    architecture: "amd64",
    os: "linux",
    rootfs: { type: "layers", diff_ids: [] },
  });
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: "sha256:" + createHash("sha256").update(config).digest("hex"),
        size: Buffer.byteLength(config),
      },
      layers: [],
    }),
  );
  const digest = "sha256:" + createHash("sha256").update(manifest).digest("hex");
  const gateway = "registry.example/runtime@" + digest;
  return {
    gateway,
    agent: gateway,
    requireImmutableDigest: true,
    gatewayManifestBase64: manifest.toString("base64"),
  };
}
