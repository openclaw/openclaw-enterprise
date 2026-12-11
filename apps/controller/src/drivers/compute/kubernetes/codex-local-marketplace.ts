import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import type {
  InspectedPluginPackage,
  PluginReleaseMap,
  PluginDesiredState,
} from "@openclaw-enterprise/contracts";
import { planCodexPluginDeployment } from "../../plugin/managed-catalog.ts";

export const IMPORTED_CODEX_MARKETPLACE = "oce-imports";

export type CodexMarketplacePlan = ReturnType<typeof planCodexMarketplace>;

/** Translate approved releases from any source format into a local Codex marketplace.
 * Only the descriptor is included in the Harness runtime manifest. */
export function planCodexMarketplace(releases: PluginReleaseMap, selections: PluginDesiredState) {
  return planCodexPluginDeployment(selections, releases, "deployment").map(
    ({ release: { id, digest }, servers: bindings }) => {
      const name = "oce-" + digest.slice(0, 24);
      const selected = bindings
        .filter(({ toolNames }) => toolNames.length)
        .map((binding) => ({
          slotId: binding.install.slotId,
          sourceId: binding.sourceId,
          policy: {
            name: binding.install.server,
            ...(binding.sourceId && {
              credentialEnvironment: binding.install.credentialEnvironment,
            }),
            tools: [...binding.toolNames].sort(),
          },
          url: binding.install.url,
        }));
      selected.sort((a, b) =>
        Buffer.compare(Buffer.from(a.policy.name), Buffer.from(b.policy.name)),
      );
      const servers = selected.map(({ policy }) => policy);
      // Codex caches by name and version. Changing the selected tools or servers must
      // replace the cached package even when the release itself is unchanged.
      const revision = createHash("sha256")
        .update(JSON.stringify({ digest, servers }))
        .digest("hex");
      const descriptor = { name, version: "1.0.0-oce.v" + revision.slice(0, 24), digest, servers };
      return { id, descriptor, selected };
    },
  );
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
export function codexMarketplaceFiles(
  releases: Readonly<Record<string, InspectedPluginPackage>>,
  plans: CodexMarketplacePlan,
): Readonly<Record<string, string>> {
  const files: Record<string, string> = {};
  const plugins = plans.map(({ id, descriptor: { name, version, servers }, selected }) => {
    const release = releases[id];
    const skills = release?.skills ?? [];
    const root = "plugins/" + name;
    files[root + "/.codex-plugin/plugin.json"] = JSON.stringify({
      name,
      version,
      ...(skills.length && { skills: "./skills/" }),
      ...(servers.length && { mcpServers: "./.mcp.json" }),
    });
    for (const skill of skills) {
      for (const file of skill.files) {
        // Codex 0.164 reads this reserved file as active skill metadata. It can
        // declare commands and additional MCP endpoints outside the approved set.
        if (file.path === "agents/openai.yaml") {
          continue;
        }
        const path = root + "/skills/" + skill.name + "/" + file.path;
        const text = Buffer.from(file.contentBase64, "base64").toString("utf8");
        files[path] =
          release?.format === "claude" && file.path === "SKILL.md"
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
