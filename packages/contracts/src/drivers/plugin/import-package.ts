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

/** Optional catalog content. Images come from the package and never affect runtime identity. */
export interface PluginPresentation {
  readonly displayName?: string;
  readonly developerName?: string;
  readonly shortDescription?: string;
  readonly longDescription?: string;
  readonly category?: string;
  readonly websiteUrl?: string;
  readonly sourceUrl?: string;
  readonly prompts?: string[];
  readonly license?: string;
  readonly logo?: string;
  readonly logoDark?: string;
  readonly screenshots?: string[];
  readonly skillIcons?: Readonly<Record<string, string>>;
}

export interface InspectedPluginPackage {
  readonly format: PluginPackageFormat;
  readonly name: string;
  readonly version?: string;
  readonly description?: string;
  readonly presentation?: PluginPresentation;
  /** Hash of the upload bytes or the canonical source descriptor for a direct MCP URL. */
  readonly archiveSha256: string;
  readonly digest: string;
  readonly marketplaceEntry?: string;
  readonly skills: readonly ImportedPluginSkill[];
  readonly mcpServers: readonly ImportedMcpServer[];
  readonly unsupported: readonly {
    readonly component: string;
    /** Existing release digests include reason. Keep revised preview copy out of the pin. */
    readonly reason: string;
    readonly displayReason?: string;
  }[];
}

export type PluginConnectionRelease = Pick<
  InspectedPluginPackage,
  "name" | "digest" | "mcpServers"
>;

/** Publication facts for catalog filtering, without archive or skill bytes. */
export type PluginReleaseSummary = PluginConnectionRelease &
  Pick<InspectedPluginPackage, "version" | "description"> & {
    readonly hasSkills: boolean;
    readonly hasTextOnlySkills: boolean;
  };

export function pluginReleaseSummary(
  release: InspectedPluginPackage,
  hasTextOnlySkills = isTextOnlyPluginRelease(release),
): PluginReleaseSummary {
  const { name, digest, mcpServers, description, version, skills } = release;
  return {
    name,
    digest,
    mcpServers,
    hasSkills: skills.length > 0,
    hasTextOnlySkills,
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
  };
}

/** A server-only release needs no skill material. Mixed releases must pass every skill check. */
export function isTextOnlyPluginRelease(
  release: Pick<InspectedPluginPackage, "skills" | "mcpServers">,
): boolean {
  if (!release.skills.length) {
    return release.mcpServers.length > 0;
  }
  return release.skills.every(
    ({ files }) =>
      files.some(({ path }) => path === "SKILL.md") &&
      files.every(({ executable, contentBase64 }) => {
        const bytes = Buffer.from(contentBase64, "base64");
        return !executable && !bytes.includes(0) && isUtf8(bytes);
      }),
  );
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
