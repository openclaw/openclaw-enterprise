import { importedPluginDigest, type PluginDesiredState } from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import {
  importedCredentialBindings,
  managedSkillCredentialBindings,
  managedMcpCredentialBindings,
} from "./managed-catalog.ts";

/** Managed Plugin bindings must be admitted into the staged deployment. */
export function requireManagedCredentialRuntime(
  selections: PluginDesiredState | undefined,
  stagedPluginIds?: ReadonlySet<string>,
): void {
  const skills = managedSkillCredentialBindings(selections);
  const mcp = managedMcpCredentialBindings(selections);
  const bound = [...skills, ...mcp].map(({ install }) => install.id);
  for (const [id, selection] of Object.entries(selections ?? {})) {
    if (importedPluginDigest(id) && importedCredentialBindings(id, selection).length) {
      bound.push(id);
    }
  }
  if (bound.some((id) => !stagedPluginIds?.has(id))) {
    throw new ConfigurationHarnessError(
      "Bound Plugin credentials require TokenService Sources and staged credential delivery.",
    );
  }
}
