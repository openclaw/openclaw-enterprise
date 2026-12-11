import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import type { ResolvedPlugin } from "./managed-catalog.ts";

/** OpenClaw sends the selected skills and their supporting files together on each worker turn. */
export function validateImportedSkillSize(plugins: readonly ResolvedPlugin[]): void {
  let bytes = 0;
  for (const { enabled, image, release } of plugins) {
    if (enabled && !image) {
      for (const skill of release.skills) {
        bytes += skill.bytes;
      }
    }
  }
  if (bytes > 8 * 1024 * 1024) {
    throw new ConfigurationHarnessError(
      "Selected imported skills exceed OpenClaw's combined 8 MiB turn resource limit.",
    );
  }
}
