import { isUtf8 } from "node:buffer";
import { Type, type Static } from "typebox";

/** Malformed package detail suitable for display. Never include supplied file contents or credentials. */
export class PluginPackageInspectionError extends Error {}

/** Files of one skill, keyed by the same name used in PluginRelease.skills. Paths are relative to SKILL.md. */
export interface PluginSkillFiles {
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
  displayName: Type.Optional(nonEmpty),
  version: Type.Optional(Type.String()),
  description: Type.Optional(Type.String()),
  digest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
});
const skill = Type.Object(
  {
    name: nonEmpty,
    bytes: Type.Integer({ minimum: 0 }),
    textOnly: Type.Optional(Type.Literal(false)),
  },
  strict,
);
const server = Type.Object(
  { name: nonEmpty, url: nonEmpty, bearerEnv: Type.Optional(nonEmpty) },
  strict,
);

export const PluginReleaseSchema = Type.Object(
  {
    id: nonEmpty,
    ...metadata.properties,
    skills: Type.Array(skill),
    mcpServers: Type.Array(server),
  },
  strict,
);

export type ReleaseMetadata = Readonly<Static<typeof metadata>>;
/** Skill metadata for selection and deployment. The package retains its files separately. */
export type PluginSkill = Readonly<Static<typeof skill>>;
export type PluginMcpServer = Readonly<Static<typeof server>>;

/** The release selected by an Agent. Skill contents stay in the package store. */
export interface PluginRelease extends ReleaseMetadata {
  readonly id: string;
  readonly skills: readonly PluginSkill[];
  readonly mcpServers: readonly PluginMcpServer[];
}

export type PluginReleaseMap = Readonly<Record<string, PluginRelease>>;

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

export interface InspectedPluginPackage extends Omit<PluginRelease, "id" | "skills"> {
  readonly format: PluginPackageFormat;
  readonly presentation?: PluginPresentation;
  /** Hash of the upload bytes or the canonical source descriptor for a direct MCP URL. */
  readonly archiveSha256: string;
  readonly marketplaceEntry?: string;
  readonly skills: readonly PluginSkillFiles[];
  readonly unsupported: readonly {
    readonly component: string;
    /** Existing release digests include reason. Keep revised preview copy out of the pin. */
    readonly reason: string;
    readonly displayReason?: string;
  }[];
}

// This function also runs in the init container when verifying the published package.
export function publishedPluginId({
  name,
  version,
}: Pick<ReleaseMetadata, "name" | "version">): string {
  const id = "occ-plugin:" + name;
  if (!version) {
    return id + "@unversioned";
  }
  const part = /^[a-zA-Z0-9._-]+$/.test(version)
    ? version
    : "~" + Buffer.from(version).toString("base64url");
  return id + "@" + part;
}

export function pluginReleaseSummary(release: InspectedPluginPackage): PluginRelease {
  const { name, displayName, version, description, digest, skills, mcpServers } = release;
  return {
    id: publishedPluginId(release),
    name,
    digest,
    mcpServers,
    ...(displayName !== undefined && { displayName }),
    ...(description !== undefined && { description }),
    ...(version !== undefined && { version }),
    skills: skills.map(({ name, files }) => ({
      name,
      ...(!files.every(({ executable, contentBase64 }) => {
        const bytes = Buffer.from(contentBase64, "base64");
        return !executable && !bytes.includes(0) && isUtf8(bytes);
      }) && { textOnly: false as const }),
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
    displayName: release.displayName,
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
