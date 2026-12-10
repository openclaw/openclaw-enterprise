import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import {
  canonicalPluginPackageContent,
  isImportedPluginSelectionSet,
  supportsCodexPluginImport,
  type InspectedPluginPackage,
  type PluginConnectionRelease,
  type PluginDesiredState,
} from "@openclaw-enterprise/contracts";
import { ConfigurationHarnessError } from "@openclaw-enterprise/occ";
import { validateImportedSkillSize } from "../../plugin/imported-skill-size.ts";
import {
  importedMcpInstall,
  managedMcpCredentialBinding,
  resolveImportedMcpSelections,
} from "../../plugin/managed-catalog.ts";

export const IMPORTED_CODEX_MARKETPLACE = "oce-imports";

export function importedCodexPluginName(digest: string): string {
  if (!/^[a-f0-9]{64}$/u.test(digest)) {
    throw new ConfigurationHarnessError("Invalid imported Codex plugin digest.");
  }
  return "oce-" + digest.slice(0, 24);
}

interface CodexServer {
  readonly name: string;
  readonly credentialEnvironment?: string;
  readonly tools: readonly string[];
}

interface CodexPlugin {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly servers: readonly CodexServer[];
}

/** Resolve the exact same policy for Codex config and the local marketplace. */
export function importedCodexPluginDescriptors(
  releases: Readonly<Record<string, PluginConnectionRelease>>,
  selections: PluginDesiredState,
): readonly CodexPlugin[] {
  return selectedPlugins(releases, selections).map(({ descriptor }) => descriptor);
}

function selectedPlugins(
  releases: Readonly<Record<string, PluginConnectionRelease>>,
  selections: PluginDesiredState,
) {
  if (Object.keys(selections).length && !isImportedPluginSelectionSet(selections)) {
    throw new ConfigurationHarnessError(
      "Select only imported plugins for Codex. Each connected MCP server needs at least one tool and no per-tool approval overrides.",
    );
  }
  // This also rejects duplicate aliases in Codex's flat MCP server namespace.
  const { managed, publicTools } = resolveImportedMcpSelections(selections, releases);
  const pluginNames = new Set<string>();
  return Object.keys(releases)
    .sort()
    .map((id) => {
      const release = releases[id]!;
      const { digest } = release;
      const name = importedCodexPluginName(digest);
      if (!selections[id]?.enabled || id !== "occ-import:" + digest || pluginNames.has(name)) {
        throw new ConfigurationHarnessError("Unexpected or duplicate imported Codex plugin.");
      }
      pluginNames.add(name);
      const selected: { policy: CodexServer; url: string }[] = [];
      for (const server of release.mcpServers) {
        const install = importedMcpInstall(release, server);
        const anonymous = publicTools.get(install.id);
        const binding = anonymous ? undefined : managedMcpCredentialBinding(managed, install);
        const tools = anonymous?.toolNames ?? binding?.toolNames;
        if (!tools) {
          continue;
        }
        selected.push({
          policy: {
            name: install.server,
            ...(binding && { credentialEnvironment: install.credentialEnvironment }),
            tools: [...tools].sort(),
          },
          url: install.url,
        });
      }
      selected.sort((a, b) =>
        Buffer.compare(Buffer.from(a.policy.name), Buffer.from(b.policy.name)),
      );
      const servers = selected.map(({ policy }) => policy);
      // Codex caches by name and version. Changing the selected tools or servers must
      // replace the cached package even when the imported archive itself is unchanged.
      const revision = createHash("sha256")
        .update(JSON.stringify({ digest, servers }))
        .digest("hex");
      const descriptor = { name, version: "1.0.0-oce.v" + revision.slice(0, 24), digest, servers };
      return { descriptor, selected };
    });
}

// Claude permits a plain Markdown skill. Codex requires YAML and a nonblank description.
// Match the importer's header boundary and keep the instruction body byte-for-byte.
function claudeSkillForCodex(name: string, text: string): string {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  const fields = header ? parseDocument(header[1]!) : undefined;
  const description: unknown = fields?.get("description");
  if (fields?.get("name") === name && typeof description === "string" && description.trim()) {
    return text.replace(/^\uFEFF/u, "");
  }
  const summary =
    typeof description === "string" && description.trim()
      ? description
      : "Imported Claude skill " + name + ".";
  return (
    "---\nname: " +
    JSON.stringify(name) +
    "\ndescription: " +
    JSON.stringify(summary) +
    "\n---\n" +
    text.slice(header?.[0].length ?? 0)
  );
}

/** Rebuild a minimal local plugin tree from approved components. Never copy source manifests. */
export function importedCodexPluginFiles(
  releases: Readonly<Record<string, InspectedPluginPackage>>,
  selections: PluginDesiredState,
): Readonly<Record<string, string>> {
  const plans = selectedPlugins(releases, selections);
  validateImportedSkillSize(Object.values(releases).flatMap(({ skills }) => skills));
  const files: Record<string, string> = {};
  const skillNames = new Set<string>();
  const plugins = plans.map(({ descriptor: { name, version, digest, servers }, selected }) => {
    const release = releases["occ-import:" + digest]!;
    if (
      createHash("sha256").update(canonicalPluginPackageContent(release)).digest("hex") !== digest
    ) {
      throw new ConfigurationHarnessError(
        "Imported Codex plugin does not match its approved digest.",
      );
    }
    if (!supportsCodexPluginImport(release) || (!release.skills.length && !servers.length)) {
      throw new ConfigurationHarnessError(
        "A Codex plugin needs text-only skills or a selected MCP server.",
      );
    }
    const root = "plugins/" + name;
    files[root + "/.codex-plugin/plugin.json"] = JSON.stringify({
      name,
      version,
      ...(release.skills.length && { skills: "./skills/" }),
      ...(servers.length && { mcpServers: "./.mcp.json" }),
    });
    for (const skill of release.skills) {
      if (
        !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(skill.name) ||
        skillNames.has(skill.name)
      ) {
        throw new ConfigurationHarnessError("Invalid or duplicate imported Codex skill name.");
      }
      skillNames.add(skill.name);
      for (const file of skill.files) {
        // Codex 0.164 reads this reserved file as active skill metadata. It can
        // declare commands and additional MCP endpoints outside the approved set.
        if (file.path === "agents/openai.yaml") {
          continue;
        }
        const path = root + "/skills/" + skill.name + "/" + file.path;
        if (
          file.path
            .split("/")
            .some(
              (part) =>
                !part ||
                part === "." ||
                part === ".." ||
                part.includes("\\") ||
                part.includes("\0"),
            ) ||
          file.path.endsWith("/SKILL.md") ||
          Object.hasOwn(files, path)
        ) {
          throw new ConfigurationHarnessError("Invalid or duplicate imported Codex skill path.");
        }
        const text = Buffer.from(file.contentBase64, "base64").toString("utf8");
        files[path] =
          release.format === "claude" && file.path === "SKILL.md"
            ? claudeSkillForCodex(skill.name, text)
            : text;
      }
    }
    if (servers.length) {
      const mcpServers = Object.fromEntries(
        selected.map(({ policy, url }) => [
          policy.name,
          {
            url,
            ...(policy.credentialEnvironment && {
              bearer_token_env_var: policy.credentialEnvironment,
            }),
            enabled_tools: policy.tools,
          },
        ]),
      );
      files[root + "/.mcp.json"] = JSON.stringify({ mcpServers });
    }
    return {
      name,
      source: { source: "local", path: "./" + root },
      policy: { installation: "AVAILABLE", authentication: "ON_USE" },
    };
  });
  if (plugins.length) {
    files[".agents/plugins/marketplace.json"] = JSON.stringify({
      name: IMPORTED_CODEX_MARKETPLACE,
      plugins,
    });
  }
  return files;
}
