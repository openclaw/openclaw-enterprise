import { Type, type Static } from "typebox";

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

const strict = { additionalProperties: false };
const nonEmpty = Type.String({ pattern: "\\S" });
const metadata = Type.Object({
  name: nonEmpty,
  version: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const skill = Type.Object({ name: nonEmpty, bytes: Type.Integer({ minimum: 0 }) }, strict);
const server = Type.Object(
  { name: nonEmpty, url: nonEmpty, bearerEnv: Type.Optional(nonEmpty) },
  strict,
);

export const PluginReleaseSchema = Type.Object(
  { ...metadata.properties, skills: Type.Array(skill), mcpServers: Type.Array(server) },
  strict,
);

export type ReleaseMetadata = Readonly<Static<typeof metadata>>;
export type ReleaseSkill = Readonly<Static<typeof skill>>;
export type ImportedMcpServer = Readonly<Static<typeof server>>;

/** Catalogs and revisions keep component metadata. Only the inspected archive holds files. */
export interface PluginRelease<
  Skill = ReleaseSkill,
  Server = ImportedMcpServer,
> extends ReleaseMetadata {
  readonly skills: readonly Skill[];
  readonly mcpServers: readonly Server[];
}

export type PluginReleaseMap = Readonly<Record<string, PluginRelease>>;

type PluginPackageFormat = "agent-plugins" | "claude" | "codex";

export interface InspectedPluginPackage extends PluginRelease<ImportedPluginSkill> {
  readonly format: PluginPackageFormat;
  readonly archiveSha256: string;
  readonly marketplaceEntry?: string;
  readonly unsupported: readonly { readonly component: string; readonly reason: string }[];
}

export function pluginReleaseSummary(release: InspectedPluginPackage): PluginRelease {
  const { name, version, description, digest, skills, mcpServers } = release;
  return {
    name,
    digest,
    mcpServers,
    ...(description !== undefined && { description }),
    ...(version !== undefined && { version }),
    skills: skills.map(({ name, files }) => ({
      name,
      bytes: files.reduce((sum, file) => sum + Buffer.byteLength(file.contentBase64, "base64"), 0),
    })),
  };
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
