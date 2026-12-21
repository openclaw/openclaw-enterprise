import { loadRuntimeConfigurationSchema } from "../../../admission/runtime-configuration-schema.ts";

// Configured plugins take precedence over bundled ones, even when the
// bundled plugin has no explicit entry. Use the pinned runtime's inventory.
export function bundledGatewayPluginIds(): string[] {
  const { schema } = loadRuntimeConfigurationSchema();
  const root = schema as {
    properties: { plugins: { properties: { entries: { properties: Record<string, unknown> } } } };
  };
  return Object.keys(root.properties.plugins.properties.entries.properties);
}

export const EXTENSION_ROOT = "/runtime-state/extensions";

// Also embedded in the Gateway launcher. Keep this function self-contained.
// A writable Gateway config can already contain the exact paths we installed.
export function gatewayExtensionConflict(
  config: unknown,
  ids: readonly string[],
  staged: boolean,
  bundled: readonly string[],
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
  const occupied = new Set([...bundled, "oce-runtime-audit", "oce-managed-mcp-policy"]);
  for (const id of plugins?.deny ?? []) {
    occupied.add(id.trim().toLowerCase());
  }
  for (const id of Object.keys(plugins?.installs ?? {})) {
    occupied.add(id.trim().toLowerCase());
  }
  const paths = plugins?.load?.paths ?? [];
  const root = "/runtime-state/extensions";
  for (const raw of paths) {
    const path = raw.trim().replace(/\/+$/u, "");
    if (staged && ids.some((id) => raw === root + "/" + id)) {
      continue;
    }
    if (path === root || path.startsWith(root + "/") || root.startsWith(path + "/")) {
      return true;
    }
    occupied.add(
      path
        .slice(path.lastIndexOf("/") + 1)
        .replace(/\.[cm]?js$/u, "")
        .toLowerCase(),
    );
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
