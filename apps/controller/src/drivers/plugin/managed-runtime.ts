import type { PluginDesiredState, PluginReleaseMap } from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import { bundledReleases, resolveManagedSelections, selectedBindings } from "./managed-catalog.ts";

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
  {
    selections,
    importedReleases,
  }: { selections: PluginDesiredState; importedReleases?: PluginReleaseMap | undefined },
  role: "gateway" | "harness",
) {
  const { servers: bindings } = resolveManagedSelections(selections, importedReleases);
  const gateway = role === "gateway";
  const packages = [];
  for (const binding of bindings) {
    const { install, toolNames, approvalToolNames } = binding;
    if (install.delivery === "image-manifest") {
      continue;
    }
    packages.push({
      kind: "imported-mcp",
      ...(gateway && { id: install.id }),
      releaseSha256: install.digest,
      server: install.server,
      manifestName: install.slotId,
      url: install.url,
      ...(binding.sourceId ? { environment: install.credentialEnvironment } : { public: true }),
      toolNames,
      ...(gateway && approvalToolNames.length && { approvalToolNames }),
    });
  }
  for (const install of bundledReleases) {
    const selection = selections[install.id];
    if (!selection || (!gateway && !selection.enabled)) {
      continue;
    }
    const binding = bindings.find((item) => item.install.id === install.id);
    packages.push({
      packageName: install.packageName,
      slotId: Object.keys(install.credentials)[0],
      ...(gateway && { id: install.id }),
      ...(selection.enabled && { releaseSha256: install.digest }),
      ...(binding?.toolNames.length && { toolNames: binding.toolNames }),
      ...(gateway &&
        binding?.approvalToolNames.length && {
          approvalToolNames: binding.approvalToolNames,
        }),
    });
  }
  return packages;
}
