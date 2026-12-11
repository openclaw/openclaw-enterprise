import type { ReleaseSkill } from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";

/** OpenClaw sends the selected skills and their supporting files together on each worker turn. */
export function validateOpenClawSkills(skills: readonly ReleaseSkill[]): void {
  const names = new Set<string>();
  let bytes = 0;
  for (const skill of skills) {
    if (names.has(skill.name)) {
      throw new ConfigurationHarnessError(
        `Two enabled plugins provide the skill "${skill.name}". Select one of them.`,
      );
    }
    names.add(skill.name);
    bytes += skill.bytes;
  }
  if (bytes > 8 * 1024 * 1024) {
    throw new ConfigurationHarnessError(
      "Selected imported skills exceed OpenClaw's combined 8 MiB turn resource limit.",
    );
  }
}
