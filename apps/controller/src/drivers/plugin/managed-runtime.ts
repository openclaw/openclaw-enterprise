import type { PluginDesiredState } from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import { type ResolvedPlugin, selectedBindings } from "./managed-catalog.ts";

/** Managed Plugin bindings must be admitted into the staged deployment. */
export function requireManagedCredentialRuntime(
  selections: PluginDesiredState | undefined,
  stagedPluginIds?: ReadonlySet<string>,
): void {
  for (const [pluginId, selection] of Object.entries(selections ?? {})) {
    if (stagedPluginIds?.has(pluginId) || !Object.keys(selectedBindings({ selection })).length) {
      continue;
    }
    throw new ConfigurationHarnessError(
      "Bound Plugin credentials require TokenService Sources and staged credential delivery.",
    );
  }
}

// Gateway and Harness derive the same MCP endpoint, alias and selected tools from the
// immutable revision. Credential values and Source IDs never enter this environment.
export function managedRuntimePackages(
  plugins: readonly ResolvedPlugin[],
  role: "gateway" | "harness",
) {
  const gateway = role === "gateway";
  const packages = [];
  for (const { image: install, enabled, servers } of plugins) {
    if (!install) {
      for (const binding of servers) {
        const { install, toolNames, approvalToolNames } = binding;
        packages.push({
          kind: "imported-mcp",
          id: install.id,
          releaseSha256: install.digest,
          server: install.server,
          manifestName: install.slotId,
          url: install.url,
          ...(binding.sourceId ? { environment: install.credentialEnvironment } : { public: true }),
          toolNames,
          ...(gateway && approvalToolNames.length && { approvalToolNames }),
        });
      }
      continue;
    }
    const binding = servers[0];
    if (!gateway && !enabled) {
      continue;
    }
    packages.push({
      packageName: install.packageName,
      slotId: Object.keys(install.credentials)[0],
      ...(gateway && { id: install.id }),
      ...(enabled && { releaseSha256: install.digest }),
      ...(binding?.toolNames.length && { toolNames: binding.toolNames }),
      ...(gateway &&
        binding?.approvalToolNames.length && {
          approvalToolNames: binding.approvalToolNames,
        }),
    });
  }
  return packages;
}
