import type { ReleaseSkill } from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";

/** OpenClaw sends the selected skills and their supporting files together on each worker turn. */
export function validateImportedSkillSize(skills: readonly ReleaseSkill[]): void {
  const bytes = skills.reduce((sum, skill) => sum + skill.bytes, 0);
  if (bytes > 8 * 1024 * 1024) {
    throw new ConfigurationHarnessError(
      "Selected imported skills exceed OpenClaw's combined 8 MiB turn resource limit.",
    );
  }
}
