import type { PluginDesiredState } from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import { selectedBindings } from "./managed-catalog.ts";

/** Managed Plugin bindings must be admitted into the staged deployment. */
export function requireManagedCredentialRuntime(
  selections: PluginDesiredState | undefined,
  stagedPluginIds?: ReadonlySet<string>,
): void {
  for (const [pluginId, selection] of Object.entries(selections ?? {})) {
    if (
      stagedPluginIds?.has(pluginId) ||
      !Object.keys(selectedBindings({ pluginId, selection })).length
    ) {
      continue;
    }
    throw new ConfigurationHarnessError(
      "Bound Plugin credentials require TokenService Sources and staged credential delivery.",
    );
  }
}
