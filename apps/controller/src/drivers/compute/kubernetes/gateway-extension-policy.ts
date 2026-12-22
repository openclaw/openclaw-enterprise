import { createRequire } from "node:module";
import { loadRuntimeConfigurationSchema } from "../../../admission/runtime-configuration-schema.ts";

export const SYSTEM_PROMPT_ID = "oce-system-prompt";
export const SYSTEM_PROMPT_PATH = "/app/oce-plugins/oce-system-prompt";

// Configured plugins take precedence over bundled ones, even when the
// bundled plugin has no explicit entry. Use the pinned runtime's inventory.
export function reservedGatewayPluginIds(ids: readonly string[], reservePrompt = true): string[] {
  // The standalone launcher renderer has no workspace dependencies. Load OCC
  // only on the controller when rendering or admitting selected extensions.
  const { pluginPolicyId } = createRequire(import.meta.url)(
    "@openclaw-enterprise/occ/browser",
  ) as typeof import("@openclaw-enterprise/occ/browser");
  const { schema } = loadRuntimeConfigurationSchema();
  const root = schema as {
    properties: { plugins: { properties: { entries: { properties: Record<string, unknown> } } } };
  };
  return [
    ...Object.keys(root.properties.plugins.properties.entries.properties),
    ...(reservePrompt ? [SYSTEM_PROMPT_ID] : []),
    "oce-runtime-audit",
    "oce-managed-mcp-policy",
    ...ids.filter((id) => pluginPolicyId(id) !== id),
  ];
}

export const EXTENSION_ROOT = "/runtime-state/extensions";

// Also embedded in the Gateway launcher. Keep this function self-contained.
// A writable Gateway config can already contain the exact paths we installed.
export function gatewayExtensionConflict(
  config: unknown,
  ids: readonly string[],
  staged: boolean,
  reserved: readonly string[],
): boolean {
  const plugins = (
    config as {
      plugins?: {
        enabled?: boolean;
        deny?: string[];
        entries?: Record<string, { enabled?: boolean }>;
        installs?: Record<string, unknown>;
        load?: { paths?: string[] };
      };
    }
  ).plugins;
  const occupied = new Set(reserved);
  for (const id of plugins?.deny ?? []) {
    occupied.add(id.trim().toLowerCase());
  }
  for (const id of Object.keys(plugins?.installs ?? {})) {
    occupied.add(id.trim().toLowerCase());
  }
  const paths = plugins?.load?.paths ?? [];
  const root = "/runtime-state/extensions";
  // A directory can export any manifest ID. Only OCE's image paths and our
  // own retained mounts have known identities before taking down a predecessor.
  for (const path of paths) {
    if (
      path !== "/app/oce-plugins/oce-runtime-audit" &&
      path !== "/usr/local/lib/oce/platform-plugins/oce-managed-mcp-policy" &&
      !(staged && ids.some((id) => path === root + "/" + id))
    ) {
      return true;
    }
  }
  for (const [id, entry] of Object.entries(plugins?.entries ?? {})) {
    if (staged && entry?.enabled === true && paths.includes(root + "/" + id)) {
      continue;
    }
    occupied.add(id.trim().toLowerCase());
  }
  return (
    plugins?.enabled === false ||
    ids.some((id) => {
      if (occupied.has(id)) {
        return true;
      }
      occupied.add(id);
      return false;
    })
  );
}
