import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import type {
  InspectedPluginPackage,
  PluginReleaseMap,
  PluginDesiredState,
  PluginSkillFiles,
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
function skillInstructions(name: string, text: string): string {
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  const fields = header ? parseDocument(header[1]!) : undefined;
  const description: unknown = fields?.get("description");
  if (fields?.get("name") === name && typeof description === "string" && description.trim()) {
    return text.replace(/^\uFEFF/u, "");
  }
  const summary =
    typeof description === "string" && description.trim()
      ? description
      : "Imported skill " + name + ".";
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
) {
  const files: Record<string, string> = {};
  const gatewaySkills: PluginSkillFiles[] = [];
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
      // Codex advertises plugin:skill. Gateway skills_read looks up that exact name.
      const qualified = name + ":" + skill.name;
      const gatewayFiles = [];
      for (const file of skill.files) {
        // Codex 0.164 reads this reserved file as active skill metadata. It can
        // declare commands and additional MCP endpoints outside the approved set.
        if (file.path === "agents/openai.yaml") {
          continue;
        }
        // The native marketplace transports text. A binary companion does not
        // prevent the rest of the skill or the plugin's MCP servers from loading.
        const bytes = Buffer.from(file.contentBase64, "base64");
        if (bytes.includes(0) || !isUtf8(bytes)) {
          continue;
        }
        const path = root + "/skills/" + skill.name + "/" + file.path;
        const text = bytes.toString("utf8");
        const instructions = file.path === "SKILL.md";
        files[path] = instructions ? skillInstructions(skill.name, text) : text;
        gatewayFiles.push({
          path: file.path,
          executable: false,
          contentBase64: instructions
            ? Buffer.from(skillInstructions(qualified, text)).toString("base64")
            : file.contentBase64,
        });
      }
      gatewaySkills.push({ name: qualified, files: gatewayFiles });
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
  return { files, gatewaySkills };
}
