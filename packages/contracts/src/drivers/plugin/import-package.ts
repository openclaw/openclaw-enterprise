import { isUtf8 } from "node:buffer";

/** Malformed package detail suitable for display. Never include supplied file contents or credentials. */
export class PluginPackageInspectionError extends Error {}

/** Content of one admitted skill directory, relative to its SKILL.md. */
export interface ImportedPluginSkill {
  readonly name: string;
  readonly files: readonly {
    readonly path: string;
    readonly contentBase64: string;
    readonly executable: boolean;
  }[];
}

export interface ImportedMcpServer {
  readonly name: string;
  readonly url: string;
  readonly bearerEnv?: string;
}

type PluginPackageFormat = "agent-plugins" | "claude" | "codex" | "mcp-url";

export interface InspectedPluginPackage {
  readonly format: PluginPackageFormat;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  /** Hash of the upload bytes or the canonical source descriptor for a direct MCP URL. */
  readonly archiveSha256: string;
  readonly digest: string;
  readonly marketplaceEntry?: string;
  readonly skills: readonly ImportedPluginSkill[];
  readonly mcpServers: readonly ImportedMcpServer[];
  readonly unsupported: readonly { readonly component: string; readonly reason: string }[];
}

export type PluginConnectionRelease = Pick<
  InspectedPluginPackage,
  "name" | "digest" | "mcpServers"
>;

/** Applies both to newly inspected files and to releases published for another Harness. */
export function pluginSkillTextError(
  path: string,
  executable: boolean,
  bytes: Uint8Array,
): string | undefined {
  if (executable || bytes.includes(0) || !isUtf8(bytes)) {
    return "Codex skills require non-executable UTF-8 text files.";
  }
  if (path !== "SKILL.md" && bytes.length > 256 * 1024) {
    return "Codex skill supporting files must each be at most 256 KiB.";
  }
  return undefined;
}

export function hasTextOnlyPluginSkills(release: Pick<InspectedPluginPackage, "skills">): boolean {
  return (
    release.skills.length > 0 &&
    release.skills.every(
      ({ files }) =>
        files.some(({ path }) => path === "SKILL.md") &&
        files.every(
          ({ path, executable, contentBase64 }) =>
            pluginSkillTextError(path, executable, Buffer.from(contentBase64, "base64")) ===
            undefined,
        ),
    )
  );
}

/** A server-only release needs no skill material. Mixed releases must pass every skill check. */
export function supportsCodexPluginImport(
  release: Pick<InspectedPluginPackage, "skills" | "mcpServers">,
): boolean {
  return release.skills.length === 0
    ? release.mcpServers.length > 0
    : hasTextOnlyPluginSkills(release);
}

/** The same release content must hash identically before and after a JSONB round trip. */
export function canonicalPluginPackageContent(
  release: Omit<InspectedPluginPackage, "digest" | "archiveSha256">,
): string {
  return JSON.stringify({
    format: release.format,
    name: release.name,
    version: release.version,
    description: release.description,
    marketplaceEntry: release.marketplaceEntry,
    skills: release.skills.map(({ name, files }) => ({
      name,
      files: files.map(({ path, contentBase64, executable }) => ({
        path,
        contentBase64,
        executable,
      })),
    })),
    mcpServers: release.mcpServers.map(({ name, url, bearerEnv }) => ({ name, url, bearerEnv })),
    unsupported: release.unsupported.map(({ component, reason }) => ({ component, reason })),
  });
}
