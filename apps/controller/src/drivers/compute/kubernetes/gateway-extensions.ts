import { EXTENSION_ROOT } from "./gateway-extension-policy.ts";
import { createHash } from "node:crypto";
import type { GatewayExtensionDescriptor, PlatformSnapshot } from "@openclaw-enterprise/contracts";
import type { LookupGatewayExtension } from "../../platform/manifest.ts";
import { ConfigurationFailure } from "./failures.ts";

type Selection = readonly Pick<PlatformSnapshot, "id" | "manifest">[];

export function gatewayExtensions(platform: Selection = []) {
  return platform.flatMap(({ manifest }) => manifest.gateway?.extensions ?? []);
}

/** A saved snapshot is authoritative for repair. Never mix saved and newly installed bytes. */
export function gatewayExtensionData(
  platform: Selection | undefined,
  lookup: LookupGatewayExtension | undefined,
  saved?: Readonly<Record<string, string>>,
): Record<string, string> {
  const data: Record<string, string> = {};
  for (const { id: registrationId, manifest } of platform ?? []) {
    for (const { id, sha256 } of manifest.gateway?.extensions ?? []) {
      const key = "extension-" + sha256;
      const source = saved ? saved[key] : lookup?.(registrationId, id, sha256);
      if (!source || createHash("sha256").update(source, "utf8").digest("hex") !== sha256) {
        throw new ConfigurationFailure("Gateway extension source is missing or changed.");
      }
      data[key] = source;
    }
  }
  if (
    saved &&
    Object.keys(saved).some((key) => key.startsWith("extension-") && !Object.hasOwn(data, key))
  ) {
    throw new ConfigurationFailure("Gateway snapshot contains an unexpected extension.");
  }
  return data;
}

export const EXTENSION_INPUT = "gateway-extension-source";

export function prepareGatewayExtensions(
  extensions: readonly GatewayExtensionDescriptor[],
): string {
  // The init container owns a fresh emptyDir. On a retry discard only the
  // previous partial extension tree, leaving the Gateway's private home alone.
  return `
{
  const { readFileSync, rmSync, writeFileSync } = require("node:fs");
  const { createHash } = require("node:crypto");
  const root = ${JSON.stringify(EXTENSION_ROOT)};
  rmSync(root, { recursive: true, force: true });
  preparePrivateDirectory(root);
  for (const { id, sha256 } of ${JSON.stringify(extensions)}) {
    const bytes = readFileSync("/runtime-extensions/extension-" + sha256);
    if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
      throw new Error("Gateway extension digest mismatch.");
    }
    const directory = root + "/" + id;
    preparePrivateDirectory(directory);
    const options = { flag: "wx", mode: 0o400 };
    writeFileSync(directory + "/index.mjs", bytes, options);
    writeFileSync(directory + "/openclaw.plugin.json", JSON.stringify({
      id,
      activation: { onStartup: true },
      configSchema: { type: "object", additionalProperties: false }
    }), options);
  }
}`;
}
