import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createGzip, gunzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import { parseDocument } from "yaml";
import {
  PluginPackageInspectionError,
  canonicalPluginPackageContent,
  isAllowedSecretBindingDestination,
  type PluginMcpServer,
  type PluginSkillFiles,
  type InspectedPluginPackage,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import { repositorySource } from "./github-source.ts";
import { imagePath, pluginPresentation } from "./import-presentation.ts";
import { hostedMcpEndpoint, importedResourceMatches, validMcpSlot } from "./import-mcp-url.ts";

const MiB = 1024 * 1024;
export const PLUGIN_ARCHIVE_MAX_BYTES = 16 * MiB;
const maxTarBytes = 32 * MiB;
const maxEntries = 4096;
const inflate = promisify(gunzip);
const schema = "https://agent-plugins.org/schemas/1.0.0/";
const packageName = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/u;
const claudePackageName = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,62}[A-Za-z0-9])?$/u;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const skillName = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const paths = ["commands", "agents", "skills", "hooks", "outputStyles", "themes"] as const;
const manifests = [
  { format: "agent-plugins", path: "plugin.json" },
  { format: "claude", path: ".claude-plugin/plugin.json" },
  { format: "codex", path: ".codex-plugin/plugin.json" },
] as const;
const marketplaces = [
  { format: "codex", path: ".agents/plugins/marketplace.json" },
  { format: "claude", path: ".claude-plugin/marketplace.json" },
  { format: "agent-plugins", path: "marketplace.json" },
] as const;
export const MARKETPLACE_INDEX_PATHS: readonly string[] = marketplaces.map(({ path }) => path);
export const PLUGIN_MANIFEST_PATHS: readonly string[] = manifests.map(({ path }) => path);
type Fields = Record<string, unknown>;
type PackageFile = { bytes: Buffer; executable: boolean };
type Files = Map<string, PackageFile & { json?: Fields | null }>;
type Archive = {
  files: Files;
  directories: ReadonlySet<string>;
  marketplace?: ReturnType<typeof readMarketplace>;
};
type Omission = InspectedPluginPackage["unsupported"][number];

export interface PluginMarketplaceEntry {
  readonly name: string;
  readonly available: boolean;
  readonly description?: string;
  readonly unavailableReason?: string;
}

function invalid(reason: string): never {
  throw new PluginPackageInspectionError(reason);
}

export function safePath(value: string): string {
  const path = value.replace(/^(?:\.\/)+/u, "").replace(/\/$/u, "");
  if (
    !path ||
    path.length > 512 ||
    /[\\:\p{Cc}\uFFFD]/u.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    invalid("Package contains an unsafe relative path.");
  }
  return path;
}

// GitHub can reorder files and change archive timestamps. Hash only a deterministic
// tarball of the selected files, preserving the executable bit checked by inspection.
export async function packPluginArchive(
  files: ReadonlyMap<string, PackageFile>,
  directories: ReadonlySet<string> = new Set(),
): Promise<Buffer> {
  if (files.size + directories.size > maxEntries) {
    invalid("Package exceeds the archive entry or file size limit.");
  }
  const names = [...files.keys(), ...directories].sort();
  // Each entry has a header and block-aligned body. Two empty blocks terminate the tar.
  let size = 1024;
  for (const name of names) {
    const file = files.get(name);
    if (safePath(name) !== name || (file && directories.has(name))) {
      invalid("Package contains duplicate or conflicting paths.");
    }
    if (file && file.bytes.length > 16 * MiB) {
      invalid("Package exceeds the archive entry or file size limit.");
    }
    size += 512 + Math.ceil((file?.bytes.length ?? 0) / 512) * 512;
    if (size > maxTarBytes) {
      invalid("The selected package exceeds 32 MiB when unpacked.");
    }
  }
  const tar = pack();
  const compressor = createGzip();
  const packed = pipeline(tar, compressor, async (chunks) => buffer(chunks));
  const mtime = new Date(0);
  for (const name of names) {
    const file = files.get(name);
    if (file) {
      tar.entry({ name, type: "file", mode: file.executable ? 0o755 : 0o644, mtime }, file.bytes);
    } else {
      tar.entry({ name, type: "directory", mode: 0o755, mtime });
    }
  }
  tar.finalize();
  const archive = await packed;
  // Extended paths can require additional PAX headers.
  if (compressor.bytesWritten > maxTarBytes) {
    invalid("The selected package exceeds 32 MiB when unpacked.");
  }
  if (archive.length > PLUGIN_ARCHIVE_MAX_BYTES) {
    invalid("The selected package exceeds 16 MiB when compressed.");
  }
  return archive;
}

async function readArchive(archive: Uint8Array): Promise<Archive> {
  if (!archive.length || archive.length > PLUGIN_ARCHIVE_MAX_BYTES) {
    invalid("Upload a tar or tar.gz package of at most 16 MiB.");
  }
  const data =
    archive[0] === 0x1f && archive[1] === 0x8b
      ? await inflate(archive, { maxOutputLength: maxTarBytes })
      : archive;
  const tar = extract();
  const entries = tar[Symbol.asyncIterator]();
  tar.end(data);
  const files: Files = new Map();
  const directories = new Set<string>();
  let count = 0;
  try {
    for (let item = await entries.next(); !item.done; item = await entries.next()) {
      const stream = item.value;
      const { name, size, type, mode } = stream.header;
      if (++count > maxEntries || !Number.isSafeInteger(size) || size < 0 || size > 16 * MiB) {
        invalid("Package exceeds the archive entry or file size limit.");
      }
      if (type === "directory" && /^(?:\.\/?)+$/u.test(name)) {
        stream.resume();
        continue;
      }
      const path = safePath(name);
      if (files.has(path) || (type !== "directory" && directories.has(path))) {
        invalid("Package contains duplicate or conflicting paths.");
      }
      for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) {
        if (files.has(dir)) {
          invalid("A file in the package is also used as a directory.");
        }
        directories.add(dir);
      }
      if (type === "directory") {
        directories.add(path);
        stream.resume();
        continue;
      }
      if (type !== "file") {
        invalid("Package contains a link or a special file.");
      }
      const parts: Buffer[] = [];
      for await (const part of stream) {
        if (!(part instanceof Uint8Array)) {
          invalid("Invalid archive file data.");
        }
        parts.push(Buffer.from(part));
      }
      files.set(path, { bytes: Buffer.concat(parts), executable: (mode & 0o111) !== 0 });
    }
  } finally {
    await entries.return?.();
  }
  return { files, directories };
}

function decodeJson(bytes: Uint8Array): Fields | null {
  if (bytes.length > MiB) {
    invalid("A declared JSON file is missing or exceeds 1 MiB.");
  }
  try {
    return asRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))) ?? null;
  } catch {
    return null;
  }
}

function jsonObject(files: Files, path: string): Fields | undefined {
  const file = files.get(path);
  if (!file) {
    invalid("A declared JSON file is missing or exceeds 1 MiB.");
  }
  // An index can contain many aliases for the same file. Decode each manifest at most once.
  if (file.json === undefined) {
    file.json = decodeJson(file.bytes);
  }
  return file.json ?? undefined;
}

function json(files: Files, path: string): Fields {
  return (
    jsonObject(files, path) ??
    invalid("A package manifest or MCP descriptor must be a JSON object.")
  );
}

function schemaRoot(files: Files): string {
  const roots = new Set([...files.keys()].map((path) => path.split("/")[0]!));
  if (roots.size !== 1) {
    return "";
  }
  const [only] = roots;
  if (
    only &&
    ![
      ".agents",
      ".codex-plugin",
      ".claude-plugin",
      "skills",
      "package.json",
      "plugin.json",
      ".mcp.json",
    ].includes(only) &&
    !files.has(only)
  ) {
    return only + "/";
  }
  return "";
}

function marketplaceIndexes(files: Files, root: string) {
  const present = marketplaces.filter(({ path }) => files.has(root + path));
  // The root index is a fallback for Claude. Codex can coexist with either index.
  return present.some(({ format }) => format === "claude")
    ? present.filter(({ format }) => format !== "agent-plugins")
    : present;
}

export interface GithubEntry {
  readonly indexPath: string;
  readonly entry: Fields;
  readonly slug: string;
  readonly root: string;
  readonly ref: string;
}

function githubEntry(descriptor: Fields, entry: Fields, indexPath: string): GithubEntry {
  const { source, path, ref, sha, repo, url } = descriptor;
  const location = source === "github" ? repo : url;
  const repositoryUrl =
    (source === "github" || source === "git-subdir") &&
    typeof location === "string" &&
    /^[^/]+\/[^/]+$/.test(location)
      ? "https://github.com/" + location
      : location;
  if (
    (source !== "url" && source !== "git-subdir" && source !== "github") ||
    (source === "github" && typeof repo !== "string") ||
    typeof repositoryUrl !== "string" ||
    !/^https:\/\/github\.com\//i.test(repositoryUrl) ||
    (ref !== undefined && typeof ref !== "string") ||
    (sha !== undefined && typeof sha !== "string") ||
    (path !== undefined && typeof path !== "string") ||
    (source === "git-subdir" && !path)
  ) {
    invalid(
      "This marketplace entry requires a separate package. Use a public GitHub source or upload the resolved package.",
    );
  }
  const { slug, ref: branch } = repositorySource({
    repositoryUrl,
    ...(ref !== undefined && { ref }),
    ...(sha !== undefined && { commit: sha }),
  });
  const root = path === undefined || path === "." || path === "./" ? "" : safePath(path) + "/";
  return { slug, root, ref: sha ?? branch, entry, indexPath };
}

export function marketplaceIndex(indexPath: string, indexBytes: Uint8Array) {
  const format =
    marketplaces.find(({ path }) => path === indexPath)?.format ??
    invalid("Unsupported marketplace index path.");
  const index = decodeJson(indexBytes) ?? invalid("A marketplace index must be a JSON object.");
  if (!Array.isArray(index.plugins) || index.plugins.length > maxEntries) {
    invalid("A marketplace must contain a list of at most 4096 plugins.");
  }
  const entries = index.plugins.map(asRecord);
  const byName = new Map<string, Fields | undefined>();
  for (const entry of entries) {
    if (typeof entry?.name === "string") {
      byName.set(entry.name, byName.has(entry.name) ? undefined : entry);
    }
  }
  function select(name: string, github = false) {
    if (!packageName.test(name)) {
      invalid("Invalid marketplace entry name.");
    }
    const entry = byName.get(name);
    if (!entry) {
      invalid("The selected marketplace entry is missing or ambiguous.");
    }
    const descriptor = asRecord(entry.source);
    const source =
      format === "codex" && descriptor?.source === "local" ? descriptor.path : entry.source;
    if (github && descriptor && descriptor.source !== "local") {
      return { dir: "", entry, remote: githubEntry(descriptor, entry, indexPath) };
    }
    if (typeof source !== "string" || (source !== "." && !source.startsWith("./"))) {
      invalid(
        "This marketplace entry requires a separate package. Upload the resolved package to inspect it.",
      );
    }
    const dir = source === "./" || source === "." ? "" : safePath(source) + "/";
    return { dir, entry };
  }
  return { format, entries, byName, select };
}

/** Only these roots need local metadata. The index still records every unavailable entry. */
export function marketplacePackageRoots(
  indexPath: string,
  indexBytes: Uint8Array,
): ReadonlySet<string> {
  const index = marketplaceIndex(indexPath, indexBytes);
  const roots = new Set<string>();
  for (const entry of index.entries) {
    if (typeof entry?.name !== "string") {
      continue;
    }
    try {
      roots.add(index.select(entry.name).dir);
    } catch (error) {
      if (!(error instanceof PluginPackageInspectionError)) {
        throw error;
      }
    }
  }
  return roots;
}

function readMarketplace(
  { files, directories }: Archive,
  root: string,
  applicable: ReturnType<typeof marketplaceIndexes>,
) {
  const indexes = applicable.map(({ path }) =>
    marketplaceIndex(path, files.get(root + path)!.bytes),
  );
  function select(name: string, github = false) {
    const matches = indexes.filter((index) => index.byName.has(name));
    if (matches.length !== 1) {
      invalid("The selected marketplace entry is missing or ambiguous.");
    }
    const index = matches[0]!;
    const selected = index.select(name, github);
    if (selected.remote) {
      return { root, entry: selected.entry, remote: true };
    }
    const dir = root + selected.dir;
    if (
      index.format === "codex" &&
      !files.has(dir + ".codex-plugin/plugin.json") &&
      !files.has(dir + "plugin.json")
    ) {
      invalid("The selected Codex package has no Codex or Agent Plugins manifest in this archive.");
    }
    if (dir && !directories.has(dir.slice(0, -1))) {
      invalid("The marketplace package directory is missing from this archive.");
    }
    return { root: dir, entry: selected.entry, marketplace: index.format };
  }
  return { entries: indexes.flatMap((index) => index.entries), select };
}

function selectedEntry(archive: Archive, root: string, selected?: string) {
  const { files } = archive;
  const applicable = marketplaceIndexes(files, root);
  if (!selected) {
    if (applicable.length && !manifests.some(({ path }) => files.has(root + path))) {
      invalid("Choose one entry from this marketplace.");
    }
    return { root, entry: undefined, marketplace: undefined };
  }
  if (!applicable.length) {
    invalid("Supply a marketplace index for the selected entry.");
  }
  archive.marketplace ??= readMarketplace(archive, root, applicable);
  return archive.marketplace.select(selected);
}

function list(value: unknown): unknown[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function skillDirs(
  files: Files,
  root: string,
  roots: ReadonlySet<string>,
  portable: boolean,
): string[] {
  const result = new Set<string>();
  for (const source of roots) {
    const prefix = source ? root + source + "/" : root;
    if (!portable && files.has(prefix + "SKILL.md")) {
      result.add(prefix);
      continue;
    }
    for (const path of files.keys()) {
      if (path.startsWith(prefix) && /^[^/]+\/SKILL\.md$/u.test(path.slice(prefix.length))) {
        result.add(path.slice(0, -"SKILL.md".length));
      }
    }
  }
  return [...result].sort();
}

function readSkillFiles(
  files: Files,
  dir: string,
  format: InspectedPluginPackage["format"],
  icons: readonly string[],
): PluginSkillFiles["files"] | string {
  // Keep binary icons in the catalog. Retain previously supported text files,
  // including SVGs, to preserve existing release digests.
  const children = [...files].filter(
    ([path, file]) =>
      path.startsWith(dir) &&
      (!icons.includes(path) || (!file.bytes.includes(0) && isUtf8(file.bytes))),
  );
  // Unsafe paths invalidate the package even when this skill cannot be delivered.
  const seen = new Set<string>();
  for (const [path] of children) {
    const relative = path.slice(dir.length);
    const parts = relative.split("/");
    if (
      parts.length > 16 ||
      parts.some(
        (part) =>
          // Linux checks NAME_MAX in bytes for each directory and file name.
          Buffer.byteLength(part, "utf8") > 255 ||
          part !== part.normalize("NFC") ||
          /[<>|"*?]|[ .]$/u.test(part) ||
          /^(?:\.git|node_modules|\.openclaw)$/iu.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)|^(?:conin|conout)\$$/iu.test(part),
      )
    ) {
      invalid("A skill contains a path the dedicated worker cannot materialize.");
    }
    const key = relative.toLowerCase();
    if (seen.has(key)) {
      invalid("The skill contains colliding file paths.");
    }
    seen.add(key);
  }
  if (
    children.length > 256 ||
    children.some(([, file]) => file.bytes.length > MiB) ||
    children.reduce((n, [, file]) => n + file.bytes.length, 0) > 8 * MiB
  ) {
    return "A skill exceeds the dedicated worker limit of 256 files, 1 MiB per file or 8 MiB in total.";
  }
  if (format === "codex") {
    for (const [path, file] of children) {
      if (file.executable || file.bytes.includes(0) || !isUtf8(file.bytes)) {
        return "Codex skills require non-executable UTF-8 text files.";
      }
      if (path !== dir + "SKILL.md" && file.bytes.length > 256 * 1024) {
        return "Codex skill supporting files must each fit the Gateway read limit of 256 KiB.";
      }
    }
  }
  const skillFiles = children.map(([path, file]) => ({
    path: path.slice(dir.length),
    contentBase64: file.bytes.toString("base64"),
    executable: file.executable,
  }));
  skillFiles.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return skillFiles;
}

function yamlObject(text: string): Fields | undefined {
  try {
    const doc = parseDocument(text, { schema: "core", strict: true });
    if (!doc.errors.length && !doc.warnings.length) {
      return asRecord(doc.toJS({ maxAliasCount: 0 }));
    }
  } catch {
    return undefined;
  }
}

function skillFrontmatter(text: string): { fields: Fields; instructions: string } | undefined {
  const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (!header) {
    return { fields: {}, instructions: text };
  }
  const fields = yamlObject(header[1]!);
  return fields && { fields, instructions: text.slice(header[0].length) };
}

export function readSkillDocument(text: string): { description?: string; instructions: string } {
  const document = skillFrontmatter(text);
  const description = document?.fields.description;
  return {
    ...(typeof description === "string" &&
      description.trim() && { description: description.trim() }),
    instructions: document?.instructions ?? text,
  };
}

function skillIconPaths(files: Files, dir: string): string[] {
  const file = files.get(dir + "agents/openai.yaml");
  if (!file || file.bytes.length > MiB) {
    return [];
  }
  const ui = asRecord(yamlObject(file.bytes.toString("utf8"))?.interface);
  return [ui?.icon_small, ui?.icon_large]
    .map((path) => imagePath(dir, path))
    .filter((path): path is string => path !== undefined && files.has(path));
}

function readSkillName(
  bytes: Buffer,
  basename: string,
  format: InspectedPluginPackage["format"],
): string | undefined {
  let fields: Fields | undefined;
  try {
    fields = skillFrontmatter(new TextDecoder("utf-8", { fatal: true }).decode(bytes))?.fields;
  } catch {
    return undefined;
  }
  if (!fields) {
    return undefined;
  }
  const name = fields.name ?? basename;
  const hasDescription = typeof fields.description === "string" && fields.description.trim() !== "";
  if (
    typeof name !== "string" ||
    !skillName.test(name) ||
    name.includes("--") ||
    (format === "agent-plugins" && (fields.name !== basename || !hasDescription)) ||
    (format === "codex" && !hasDescription)
  ) {
    return undefined;
  }
  return name;
}

function unwrapMcpServers(source: unknown): unknown {
  const record = asRecord(source);
  if (!record || !Object.hasOwn(record, "mcpServers")) {
    return source;
  }
  const inner = asRecord(record.mcpServers);
  if (
    inner &&
    (typeof inner.url === "string" ||
      typeof inner.command === "string" ||
      typeof inner.type === "string" ||
      Array.isArray(inner.args))
  ) {
    return source;
  }
  return record.mcpServers;
}

const httpTransports = new Set<unknown>([undefined, "http", "streamable-http", "streamable_http"]);

function hostedServer(name: string, value: unknown, portable: boolean): PluginMcpServer | string {
  if (!validMcpSlot(name)) {
    return "Use a non-reserved MCP server name of 1 to 128 printable characters.";
  }
  const server = asRecord(value);
  if (!server || server.command !== undefined || typeof server.url !== "string") {
    return "Only hosted Streamable HTTP MCP servers are supported.";
  }
  // Agent Plugins 1.0 defines a closed server schema. Claude and Codex also
  // supply client metadata (including OAuth registrations) that OCE never copies.
  if (portable) {
    if (
      server.type !== "streamable-http" ||
      Object.keys(server).some((key) => !["type", "url", "headers"].includes(key))
    ) {
      return "Expected an Agent Plugins 1.0 Streamable HTTP server.";
    }
  } else if (!httpTransports.has(server.type)) {
    return "Only hosted Streamable HTTP MCP servers are supported.";
  }
  // Dropping these settings would change access or enable tools the package disabled.
  if (
    server.enabled === false ||
    server.disabled === true ||
    server.enabled_tools !== undefined ||
    (server.disabled_tools !== undefined &&
      (!Array.isArray(server.disabled_tools) || server.disabled_tools.length !== 0))
  ) {
    return "This server declares an enablement policy that OCE cannot apply.";
  }
  for (const field of [server.http_headers, server.env_http_headers]) {
    if (field === undefined) {
      continue;
    }
    const headers = asRecord(field);
    if (!headers || Object.keys(headers).length) {
      return "This server declares request headers that OCE cannot apply.";
    }
  }
  const url = hostedMcpEndpoint(server.url);
  if (typeof url === "string") {
    return url;
  }
  // Discovery determines the OAuth resource. A package hint must cover this endpoint.
  if (
    server.oauth_resource !== undefined &&
    !importedResourceMatches(url.href, server.oauth_resource)
  ) {
    return "The declared OAuth resource does not cover this MCP server URL.";
  }
  // Both forms require an OCE Credential Source. Never read the named environment variable.
  let bearerEnv = server.bearer_token_env_var;
  const headers = server.headers === undefined ? {} : asRecord(server.headers);
  if (!headers) {
    return "Invalid HTTP headers.";
  }
  const keys = Object.keys(headers);
  if (keys.length) {
    const key = keys[0]!;
    const header = headers[key];
    const token = typeof header === "string" && /^Bearer \$\{([^}]+)\}$/iu.exec(header)?.[1];
    if (
      keys.length !== 1 ||
      key.toLowerCase() !== "authorization" ||
      !token ||
      (bearerEnv !== undefined && bearerEnv !== token)
    ) {
      return "Only an Authorization bearer placeholder bound through OCE is supported.";
    }
    bearerEnv = token;
  }
  if (bearerEnv === undefined) {
    return { name, url: url.href };
  }
  if (typeof bearerEnv !== "string" || !isAllowedSecretBindingDestination(bearerEnv)) {
    return "Invalid bearer token environment variable.";
  }
  return { name, url: url.href, bearerEnv };
}

function packageMetadata(
  files: Files,
  root: string,
  entry?: Fields,
  marketplace?: (typeof marketplaces)[number]["format"],
) {
  const found = manifests.filter(({ path }) => files.has(root + path));
  // A marketplace identifies the intended format in a dual Claude/Codex repository.
  // Portable declarations retain precedence over client-specific overlays.
  let [declared] = found;
  if (found.length > 1 && declared?.format !== "agent-plugins") {
    declared =
      found.find(({ format }) => format === marketplace) ??
      invalid("Package has multiple plugin manifests. Supply one unambiguous package.");
  }
  const format = declared?.format ?? "claude";
  const portable = format === "agent-plugins";
  const claude = declared?.format === "claude";
  const codex = format === "codex";
  const manifest = declared ? json(files, root + declared.path) : (entry ?? {});
  if (portable && manifest.$schema !== schema + "plugin.schema.json") {
    invalid("Unsupported Agent Plugins manifest schema.");
  }
  if (claude && entry?.strict === false && paths.some((field) => field in entry)) {
    invalid(
      "The Claude marketplace entry conflicts with the package manifest under strict: false.",
    );
  }
  const name = codex ? manifest.name : (manifest.name ?? entry?.name ?? posix.basename(root));
  if (
    typeof name !== "string" ||
    !(claude ? claudePackageName : packageName).test(name) ||
    name.includes("--") ||
    name.includes("..")
  ) {
    invalid("Invalid or missing plugin name.");
  }
  if (codex && entry && entry.name !== name) {
    invalid("The selected entry and Codex manifest must name the same plugin.");
  }
  const version = manifest.version ?? entry?.version;
  const description = manifest.description ?? entry?.description;
  if (
    (version !== undefined && (typeof version !== "string" || version.length > 256)) ||
    (description !== undefined && (typeof description !== "string" || description.length > 4096))
  ) {
    invalid("Invalid plugin version or description.");
  }
  return { format, portable, claude, codex, manifest, name, version, description };
}

function inspectContents(archive: Archive, marketplaceEntry?: string) {
  const { files } = archive;
  const base = schemaRoot(files);
  const { root, entry, marketplace } = selectedEntry(archive, base, marketplaceEntry);
  const { format, portable, claude, codex, manifest, name, version, description } = packageMetadata(
    files,
    root,
    entry,
    marketplace,
  );
  const omissions = new Map<string, Omission>();
  const omit = (
    component: string,
    reason = "This component does not run on the dedicated OpenClaw worker.",
    displayReason?: string,
  ) => {
    omissions.set(component, { component, reason, ...(displayReason && { displayReason }) });
  };
  const declaredRoots = portable
    ? []
    : [...list(manifest.skills), ...(claude ? list(entry?.skills) : [])];
  const rootIsSelection =
    entry && root === base && list(entry.skills).length > 0 && format === "claude";
  const roots = new Set<string>();
  let rootSkill =
    format === "claude" &&
    !rootIsSelection &&
    !declaredRoots.length &&
    ![...files.keys()].some((path) => path.startsWith(root + "skills/")) &&
    files.has(root + "SKILL.md");
  for (const value of declaredRoots) {
    if (value === "." || value === "./") {
      if (codex) {
        invalid("Codex skill roots must be subdirectories of the package.");
      }
      if (files.has(root + "SKILL.md")) {
        rootSkill = true;
      } else {
        roots.add("");
      }
      continue;
    }
    if (typeof value !== "string" || !value.startsWith("./")) {
      invalid("Skill roots must be package-relative directories.");
    }
    const dir = safePath(value);
    if (!roots.has(dir) && ![...files.keys()].some((path) => path.startsWith(root + dir + "/"))) {
      invalid("A declared skill directory is unavailable in this package.");
    }
    roots.add(dir);
  }
  if (!rootIsSelection && !(codex && declaredRoots.length)) {
    roots.add("skills");
  }
  const skills: PluginSkillFiles[] = [];
  const icons = new Map<string, string[]>();
  function addSkill(dir: string, index: number, source = files, basename = posix.basename(dir)) {
    const skillIcons = skillIconPaths(files, dir);
    const material = readSkillFiles(source, dir, format, skillIcons);
    const component = skillName.test(basename) ? "skill:" + basename : `skills[${index}]`;
    if (typeof material === "string") {
      omit(component, material);
      return;
    }
    const skill = readSkillName(source.get(dir + "SKILL.md")!.bytes, basename, format);
    if (!skill) {
      if (!portable) {
        invalid("The skill needs valid metadata and a portable name.");
      }
      omit(
        component,
        "The skill has invalid metadata. Its name must match its directory and it needs a description.",
      );
      return;
    }
    if (skills.some((item) => item.name === skill)) {
      invalid("Package includes two skills with the same effective name.");
    }
    icons.set(skill, skillIcons);
    skills.push({ name: skill, files: material });
  }
  if (rootSkill) {
    // A root skill can carry arbitrary supporting files, but sibling plugin components have separate semantics.
    const components = new Set([
      ".claude-plugin",
      ".mcp.json",
      ".lsp.json",
      "skills",
      "hooks",
      "commands",
      "agents",
      "bin",
      "themes",
      "output-styles",
      "monitors",
      "channels",
      "workflows",
      "settings.json",
      "openclaw.plugin.json",
      "package.json",
      "marketplace.json",
    ]);
    const skillFiles = new Map(
      [...files].filter(
        ([path]) =>
          path.startsWith(root) && !components.has(path.slice(root.length).split("/")[0]!),
      ),
    );
    addSkill(root, 0, skillFiles, name);
  }
  for (const [index, dir] of skillDirs(files, root, roots, portable).entries()) {
    addSkill(dir, rootSkill ? index + 1 : index);
  }
  const servers = new Map<string, unknown>();
  let remainingDeclarations = maxEntries;
  function addDescriptor(descriptor: unknown) {
    const map = asRecord(descriptor);
    if (!map) {
      invalid("An MCP declaration must be a map of server names.");
    }
    remainingDeclarations -= Object.keys(map).length;
    if (remainingDeclarations < 0) {
      invalid("A package can declare at most 4096 MCP servers across its descriptors.");
    }
    for (const [key, value] of Object.entries(map)) {
      if (!servers.has(key)) {
        servers.set(key, value);
      }
    }
  }
  if (portable && files.has(root + "mcp.json")) {
    const mcp = jsonObject(files, root + "mcp.json");
    if (
      !mcp ||
      mcp.$schema !== schema + "mcp.schema.json" ||
      !asRecord(mcp.mcpServers) ||
      Object.keys(mcp).some((k) => !["$schema", "mcpServers"].includes(k))
    ) {
      omit("mcp.json", "Unsupported Agent Plugins MCP descriptor.");
    } else {
      addDescriptor(mcp.mcpServers);
    }
  }
  if (!portable) {
    if (codex && Array.isArray(manifest.mcpServers)) {
      invalid("Codex mcpServers must be a single JSON path or server map.");
    }
    const defaults =
      files.has(root + ".mcp.json") && (!codex || manifest.mcpServers === undefined)
        ? ["./.mcp.json"]
        : [];
    // Walk backwards so the last declaration wins, reading each file once across aliases.
    const seenPaths = new Set<string>();
    for (const source of [...defaults, ...list(manifest.mcpServers)].reverse()) {
      if (typeof source !== "string") {
        addDescriptor(unwrapMcpServers(source));
      } else if (source.startsWith("./") && source.endsWith(".json")) {
        const path = root + safePath(source);
        if (seenPaths.has(path)) {
          continue;
        }
        seenPaths.add(path);
        addDescriptor(unwrapMcpServers(json(files, path)));
      } else {
        omit(
          "mcpServers",
          "Only in-package JSON descriptors and inline server maps are supported.",
        );
      }
    }
  }
  const mcpServers: PluginMcpServer[] = [];
  const sortedServers = [...servers].sort(([a], [b]) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  );
  for (const [index, [key, value]] of sortedServers.entries()) {
    const hosted = hostedServer(key, value, portable);
    if (typeof hosted === "string") {
      omit(
        identifier.test(key) ? "mcp:" + key : `mcpServers[${index}]`,
        hosted,
        asRecord(value)?.command !== undefined
          ? "This MCP server starts a local process. OCE imports remote MCP servers only."
          : undefined,
      );
    } else {
      mcpServers.push(hosted);
    }
  }
  const defaults: Record<string, string> = {
    ...(codex ? { apps: ".app.json" } : {}),
    executables: "bin/",
    commands: "commands/",
    agents: "agents/",
    hooks: "hooks/hooks.json",
    lspServers: ".lsp.json",
    outputStyles: "output-styles/",
    themes: "themes/",
    settings: "settings.json",
    workflows: "workflows/",
    monitors: "monitors/",
    channels: "channels/",
    nativeExtension: "openclaw.plugin.json",
  };
  for (const [field, location] of Object.entries(defaults)) {
    if (
      Object.hasOwn(manifest, field) ||
      (entry && paths.some((p) => p === field && p in entry)) ||
      [...files.keys()].some((path) =>
        location.endsWith("/") ? path.startsWith(root + location) : path === root + location,
      )
    ) {
      omit(field, undefined, field === "apps" ? "OCE skips ChatGPT app integrations." : undefined);
    }
  }
  for (const key of ["experimental", "userConfig", "dependencies", "extensions"]) {
    if (Object.hasOwn(manifest, key)) {
      omit(key);
    }
  }
  if (files.has(root + "package.json") && asRecord(json(files, root + "package.json").scripts)) {
    omit("package scripts", "Package scripts are never run during import.");
  }
  const presentation = pluginPresentation(files, root, manifest, entry, icons);
  const result: Omit<InspectedPluginPackage, "archiveSha256" | "digest"> = {
    format,
    name,
    ...(typeof version === "string" ? { version } : {}),
    ...(typeof description === "string" ? { description } : {}),
    ...(marketplaceEntry ? { marketplaceEntry } : {}),
    ...(presentation && { presentation }),
    skills,
    mcpServers,
    unsupported: [...omissions.values()],
  };
  return result;
}

async function inspectArchive<T>(
  archive: Uint8Array | Archive,
  inspect: (contents: Archive) => T,
): Promise<T> {
  try {
    return inspect(archive instanceof Uint8Array ? await readArchive(archive) : archive);
  } catch (error) {
    if (error instanceof PluginPackageInspectionError) {
      throw error;
    }
    throw new PluginPackageInspectionError(
      "Could not read the tar package, its UTF-8 metadata or its bounded skill resources.",
    );
  }
}

// Each upload has its own Buffer. Reuse its unpacked files across selections while
// keeping the normal Driver inspection and digest check for every plugin.
const unpacked = new WeakMap<Uint8Array, { archiveSha256: string; contents: Archive }>();

export async function prepareMarketplaceArchive(archive: Buffer) {
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const contents = await inspectArchive(archive, (contents) => contents);
  unpacked.set(archive, { archiveSha256, contents });
  return archive;
}

/** Listing resolves local metadata only. Preview inspects the selected skills and MCP servers. */
export async function listPluginMarketplaceEntries(
  archive: Uint8Array,
  source: "upload" | "github" = "upload",
): Promise<{ entries: readonly PluginMarketplaceEntry[]; standalone?: true }> {
  return inspectArchive(archive, (contents) => {
    const { files } = contents;
    // GitHub already removes its wrapper and retains only manifests when listing.
    const base = source === "github" ? "" : schemaRoot(files);
    const indexes = marketplaceIndexes(files, base);
    if (!indexes.length) {
      packageMetadata(files, base);
      return { entries: [], standalone: true };
    }
    const { entries, select } = readMarketplace(contents, base, indexes);
    const rows = entries.map((entry, index) => {
      const name =
        typeof entry?.name === "string" && packageName.test(entry.name)
          ? entry.name
          : `Entry ${index + 1}`;
      try {
        const selected = select(name, source === "github");
        if (selected.remote) {
          const { description } = selected.entry;
          return { name, available: true, ...(typeof description === "string" && { description }) };
        }
        const { description } = packageMetadata(
          files,
          selected.root,
          selected.entry,
          selected.marketplace,
        );
        return {
          name,
          available: true,
          ...(description === undefined ? {} : { description }),
        };
      } catch (error) {
        if (!(error instanceof PluginPackageInspectionError)) {
          throw error;
        }
        return { name, available: false, unavailableReason: error.message };
      }
    });
    const standalone = source === "upload" && manifests.some(({ path }) => files.has(base + path));
    return { entries: rows, ...(standalone && { standalone: true }) };
  });
}

export async function inspectPluginPackage(
  archive: Uint8Array,
  marketplaceEntry?: string,
): Promise<InspectedPluginPackage> {
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const cached = unpacked.get(archive);
  const input = cached?.archiveSha256 === archiveSha256 ? cached.contents : archive;
  return inspectArchive(input, (contents) => {
    const result = inspectContents(contents, marketplaceEntry);
    return {
      ...result,
      archiveSha256,
      digest: createHash("sha256").update(canonicalPluginPackageContent(result)).digest("hex"),
    };
  });
}
