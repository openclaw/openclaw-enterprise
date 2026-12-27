import { createHash } from "node:crypto";
import { asRecord } from "@openclaw-enterprise/utils";
import { ConfigurationFailure } from "./failures.ts";

const MANIFEST_TYPES = new Set([
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
]);
const CONFIG_TYPES = new Set([
  "application/vnd.oci.image.config.v1+json",
  "application/vnd.docker.container.image.v1+json",
]);
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const unavailable = () =>
  new ConfigurationFailure(
    "Gateway version inspection requires a verified platform manifest for the configured image.",
  );

async function bytes(response: Response, limit: number): Promise<Buffer> {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw unavailable();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return Buffer.concat(chunks);
      }
      size += value.length;
      if (size > limit) {
        throw unavailable();
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
}

/** Anonymous metadata only; never read pull secrets or send credentials to a challenge host. */
async function registryManifest(
  image: string,
  digest: string,
  signal: AbortSignal,
): Promise<Buffer> {
  const match =
    /^([a-z0-9.-]+(?::[0-9]+)?)\/([a-z0-9_./-]+)(?::[A-Za-z0-9_.-]+)?@(sha256:[a-f0-9]{64})$/u.exec(
      image,
    );
  if (!match || match[3] !== digest || !DIGEST.test(digest)) {
    throw unavailable();
  }
  const registry = new URL("https://" + match[1]);
  const repository = match[2]!;
  if (repository.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw unavailable();
  }
  const url = new URL("/v2/" + repository + "/manifests/" + digest, registry);
  const bound = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const headers: Record<string, string> = { accept: [...MANIFEST_TYPES].join(", ") };
  let response = await fetch(url, {
    headers,
    redirect: "error",
    credentials: "omit",
    signal: bound,
  });
  if (response.status === 401) {
    const challenge = response.headers.get("www-authenticate") ?? "";
    await response.body?.cancel();
    if (!/^Bearer /iu.test(challenge) || challenge.length > 4096) {
      throw unavailable();
    }
    const fields = new Map<string, string>();
    for (const entry of challenge.slice(7).matchAll(/(?:^|,)\s*([a-z_]+)="([^"\r\n]*)"/giu)) {
      if (fields.has(entry[1]!.toLowerCase())) {
        throw unavailable();
      }
      fields.set(entry[1]!.toLowerCase(), entry[2]!);
    }
    const realm = new URL(fields.get("realm") ?? "invalid:");
    const service = fields.get("service");
    if (
      realm.origin !== registry.origin ||
      realm.username ||
      realm.password ||
      realm.hash ||
      (service !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/u.test(service))
    ) {
      throw unavailable();
    }
    realm.searchParams.set("scope", "repository:" + repository + ":pull");
    if (service) {
      realm.searchParams.set("service", service);
    }
    const tokenBody = asRecord(
      JSON.parse(
        (
          await bytes(
            await fetch(realm, { redirect: "error", credentials: "omit", signal: bound }),
            32_768,
          )
        ).toString("utf8"),
      ),
    );
    const token = tokenBody?.token ?? tokenBody?.access_token;
    if (
      typeof token !== "string" ||
      token.length > 16_384 ||
      !/^[A-Za-z0-9._~+/-]+=*$/u.test(token)
    ) {
      throw unavailable();
    }
    headers.authorization = "Bearer " + token;
    response = await fetch(url, { headers, redirect: "error", credentials: "omit", signal: bound });
  }
  return bytes(response, 4 * 1024 * 1024);
}

const INLINE_BYTES = 64 * 1024;
export const GATEWAY_MANIFEST_BASE64_LIMIT = Math.ceil(INLINE_BYTES / 3) * 4;

function inlineManifest(value: string): Buffer {
  if (typeof value !== "string" || !value || value.length > GATEWAY_MANIFEST_BASE64_LIMIT) {
    throw unavailable();
  }
  const blob = Buffer.from(value, "base64");
  if (blob.length > INLINE_BYTES || blob.toString("base64") !== value) {
    throw unavailable();
  }
  return blob;
}

/** The node may have imported an alias with no reachable registry. Never replace
 * supplied evidence with a registry read if it is stale or malformed. */
export async function gatewayPlatformManifest(
  image: string,
  digest: string,
  signal: AbortSignal,
  manifestBase64?: string,
): Promise<string> {
  signal.throwIfAborted();
  if (!DIGEST.test(digest) || !image.endsWith("@" + digest)) {
    throw unavailable();
  }
  const blob =
    manifestBase64 === undefined
      ? await registryManifest(image, digest, signal)
      : inlineManifest(manifestBase64);
  if ("sha256:" + createHash("sha256").update(blob).digest("hex") !== digest) {
    throw unavailable();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(blob));
  } catch {
    throw unavailable();
  }
  const manifest = asRecord(parsed);
  const config = asRecord(manifest?.config);
  if (
    manifest?.schemaVersion !== 2 ||
    typeof manifest.mediaType !== "string" ||
    !MANIFEST_TYPES.has(manifest.mediaType) ||
    manifest.manifests !== undefined ||
    typeof config?.mediaType !== "string" ||
    !CONFIG_TYPES.has(config.mediaType) ||
    typeof config.digest !== "string" ||
    !DIGEST.test(config.digest) ||
    !Array.isArray(manifest.layers) ||
    !manifest.layers.every((value) => {
      const layer = asRecord(value);
      return typeof layer?.digest === "string" && DIGEST.test(layer.digest);
    })
  ) {
    throw unavailable();
  }
  return config.digest;
}
