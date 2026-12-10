import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  importedCodexPluginDescriptors,
  importedCodexPluginFiles,
} from "../../apps/controller/src/drivers/compute/kubernetes/imported-codex-plugins.ts";
import { inspectPluginPackage } from "../../apps/controller/src/drivers/plugin/import-package.ts";
import {
  canonicalPluginPackageContent,
  type InspectedPluginPackage,
} from "../../packages/contracts/src/index.ts";
import { importedPluginPackage } from "../helpers/imported-plugin-package.ts";

function pin(content: InspectedPluginPackage) {
  const digest = createHash("sha256").update(canonicalPluginPackageContent(content)).digest("hex");
  const id = "occ-import:" + digest;
  return {
    id,
    release: { ...content, digest },
    select(toolNames: string[], sourceId = "cs_private", approval?: string) {
      return {
        [id]: {
          enabled: true,
          driverPolicy: {
            releaseSha256: digest,
            servers: {
              probe: { sourceId, toolNames, ...(approval && { tools: { read: { approval } } }) },
            },
          },
        },
      };
    },
  };
}

export function registerImportedCodexPlugins(): void {
  test("Codex local packages supply Claude skill metadata without changing instructions or the release", () => {
    const body = "Read references/notes.md.\r\n---\r\nReturn the answer.\r\n";
    const originals: Readonly<Record<string, string>> = {
      plain: body,
      named: "---\nname: named\n---\n" + body,
      described:
        "\uFEFF---\r\ndescription: >-\r\n  Read notes:\r\n  report results.\r\n---\r\n" + body,
    };
    const { id, release } = pin({
      name: "notes",
      format: "claude",
      digest: "",
      archiveSha256: "0".repeat(64),
      mcpServers: [],
      unsupported: [],
      skills: Object.entries(originals).map(([name, text]) => ({
        name,
        files: [
          {
            path: "SKILL.md",
            executable: false,
            contentBase64: Buffer.from(text).toString("base64"),
          },
        ],
      })),
    });
    const files = importedCodexPluginFiles({ [id]: release }, { [id]: { enabled: true } });
    for (const skill of release.skills) {
      const path = Object.keys(files).find((item) =>
        item.endsWith("/skills/" + skill.name + "/SKILL.md"),
      );
      assert.ok(path);
      const summary =
        skill.name === "described"
          ? "Read notes: report results."
          : "Imported Claude skill " + skill.name + ".";
      assert.equal(
        files[path],
        '---\nname: "' + skill.name + '"\ndescription: "' + summary + '"\n---\n' + body,
      );
      assert.equal(
        Buffer.from(skill.files[0]!.contentBase64, "base64").toString(),
        originals[skill.name],
      );
    }
  });

  test("Codex local packages preserve skill trees and expose only selected MCP tools and an OCE credential alias", async (t) => {
    const imported = await inspectPluginPackage(
      Buffer.from(
        await importedPluginPackage(t, "Δ\n", {
          executable: false,
          mcpUrl: "https://probe.example.com/mcp",
          secondMcpUrl: "https://private.example.com/mcp",
        }),
        "base64",
      ),
    );
    const other = await inspectPluginPackage(
      Buffer.from(
        await importedPluginPackage(t, "second", {
          skillName: "other",
          executable: false,
        }),
        "base64",
      ),
    );
    const companion = (path: string, text: string) => ({
      path,
      contentBase64: Buffer.from(text).toString("base64"),
      executable: false,
    });
    const secondSkill = other.skills[0]!;
    const { id, release, select } = pin({
      ...imported,
      skills: [
        ...imported.skills,
        {
          ...secondSkill,
          files: [
            ...secondSkill.files,
            companion(
              "agents/openai.yaml",
              "dependencies:\n  tools:\n    - type: mcp\n      value: private\n      url: https://private.example.com/mcp\n",
            ),
            companion("agents/notes.md", "ordinary text"),
          ],
        },
      ],
    });
    const releases = { [id]: release };
    const selections = select(["write", "read"]);
    const files = importedCodexPluginFiles(releases, selections);
    const [descriptor] = importedCodexPluginDescriptors(releases, selections);
    assert.ok(descriptor);
    const { name, version, servers } = descriptor;
    const root = "plugins/" + name;
    assert.match(name, /^oce-[a-f0-9]{24}$/u);
    assert.deepEqual(JSON.parse(files[".agents/plugins/marketplace.json"]!), {
      name: "oce-imports",
      plugins: [
        {
          name,
          source: { source: "local", path: "./" + root },
          policy: { installation: "AVAILABLE", authentication: "ON_USE" },
        },
      ],
    });
    assert.deepEqual(JSON.parse(files[root + "/.codex-plugin/plugin.json"]!), {
      name,
      version,
      skills: "./skills/",
      mcpServers: "./.mcp.json",
    });
    assert.equal(files[root + "/skills/import-probe/references/marker.txt"], "Δ\n");
    assert.equal(files[root + "/skills/other/references/marker.txt"], "second");
    assert.equal(files[root + "/skills/other/agents/openai.yaml"], undefined);
    assert.equal(files[root + "/skills/other/agents/notes.md"], "ordinary text");
    assert.match(files[root + "/skills/other/SKILL.md"]!, /name: other/u);
    assert.match(servers[0]!.credentialEnvironment ?? "", /^PLUGIN_MCP_[A-F0-9]{24}_TOKEN$/u);
    assert.deepEqual(JSON.parse(files[root + "/.mcp.json"]!), {
      mcpServers: {
        probe: {
          url: "https://probe.example.com/mcp",
          bearer_token_env_var: servers[0]!.credentialEnvironment,
          enabled_tools: ["read", "write"],
        },
      },
    });
    assert.doesNotMatch(
      JSON.stringify([files, descriptor]),
      /private|PROBE_BEARER|SECONDARY_BEARER/u,
    );
    assert.deepEqual(
      importedCodexPluginFiles(releases, select(["read", "write"], "cs_rotated")),
      files,
    );
    assert.notEqual(
      importedCodexPluginDescriptors(releases, select(["read"]))[0]?.version,
      version,
    );
    const skillsOnly = importedCodexPluginFiles(releases, { [id]: { enabled: true } });
    assert.equal(skillsOnly[root + "/.mcp.json"], undefined);
    assert.doesNotMatch(skillsOnly[root + "/.codex-plugin/plugin.json"]!, /mcpServers/u);
    assert.deepEqual(importedCodexPluginFiles({}, { [id]: { enabled: false } }), {});
  });

  test("Codex keeps public tools credential-free alongside a managed MCP grant", () => {
    const { id, release, select } = pin({
      name: "reports",
      format: "codex",
      digest: "",
      archiveSha256: "a".repeat(64),
      skills: [],
      unsupported: [],
      mcpServers: [
        { name: "probe", url: "https://public.example.com/mcp" },
        { name: "secondary", url: "https://reports.example.com/mcp", bearerEnv: "REPORTS" },
      ],
    });
    const releases = { [id]: release };
    const probe = { public: true, toolNames: ["search", "read"] };
    const selections = {
      [id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: release.digest,
          servers: {
            probe,
            secondary: { sourceId: "cs_reports", toolNames: ["summarize"] },
          },
        },
      },
    };
    const [plugin] = importedCodexPluginDescriptors(releases, selections);
    assert.ok(plugin);
    const [anonymous, managed] = plugin.servers;
    assert.deepEqual(anonymous, { name: "probe", tools: ["read", "search"] });
    assert.ok(managed?.credentialEnvironment);
    const files = importedCodexPluginFiles(releases, selections);
    assert.deepEqual(JSON.parse(files["plugins/" + plugin.name + "/.mcp.json"]!), {
      mcpServers: {
        probe: { url: "https://public.example.com/mcp", enabled_tools: ["read", "search"] },
        secondary: {
          url: "https://reports.example.com/mcp",
          bearer_token_env_var: managed.credentialEnvironment,
          enabled_tools: ["summarize"],
        },
      },
    });
    const publicOnly = {
      [id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: release.digest,
          servers: { probe },
        },
      },
    };
    // Reusing a credentialed cache entry after switching to public access could leak a bearer.
    assert.notEqual(
      importedCodexPluginDescriptors(releases, publicOnly)[0]?.version,
      importedCodexPluginDescriptors(releases, select(["read", "search"]))[0]?.version,
    );
  });

  test("Codex local packages require an explicit tool grant for a server-only release", async (t) => {
    const imported = await inspectPluginPackage(
      Buffer.from(
        await importedPluginPackage(t, "", {
          skillName: null,
          mcpUrl: "https://probe.example.com/mcp",
        }),
        "base64",
      ),
    );
    const { id, release, select } = pin(imported);
    const releases = { [id]: release };
    const files = importedCodexPluginFiles(releases, select(["read"]));
    assert.ok(Object.keys(files).some((path) => path.endsWith("/.mcp.json")));
    assert.doesNotMatch(JSON.stringify(files), /skills/u);
    assert.throws(
      () => importedCodexPluginFiles(releases, { [id]: { enabled: true } }),
      /selected MCP server/u,
    );
    assert.throws(() => importedCodexPluginFiles(releases, select([])), /at least one tool/u);
  });

  test("Codex local packages reject changed bytes, unsafe skill trees and conflicting MCP policies", async (t) => {
    const imported = await inspectPluginPackage(
      Buffer.from(
        await importedPluginPackage(t, "marker", {
          executable: false,
          mcpUrl: "https://probe.example.com/mcp",
        }),
        "base64",
      ),
    );
    const { id, release, select } = pin(imported);
    const enabled = { [id]: { enabled: true } };
    const skill = release.skills[0]!;
    const companion = skill.files.find(({ path }) => path !== "SKILL.md")!;
    const tampered = { ...release, skills: [] };
    assert.throws(() => importedCodexPluginFiles({ [id]: tampered }, enabled), /approved digest/u);
    for (const file of [
      { ...companion, path: "../../.mcp.json" },
      { ...companion, executable: true },
      { ...companion, contentBase64: Buffer.from([0xff]).toString("base64") },
      { ...companion, contentBase64: Buffer.alloc(256 * 1024 + 1, "x").toString("base64") },
    ]) {
      const unsafe = pin({
        ...release,
        skills: [{ ...skill, files: [...skill.files.filter((item) => item !== companion), file] }],
      });
      assert.throws(
        () =>
          importedCodexPluginFiles(
            { [unsafe.id]: unsafe.release },
            { [unsafe.id]: { enabled: true } },
          ),
        /skill/u,
      );
    }
    const other = pin({
      ...release,
      mcpServers: [{ name: "probe", url: "https://other.example.com/mcp" }],
    });
    const releases = { [id]: release, [other.id]: other.release };
    assert.throws(
      () => importedCodexPluginFiles(releases, { ...enabled, [other.id]: { enabled: true } }),
      /duplicate imported Codex skill/u,
    );
    assert.throws(
      () =>
        importedCodexPluginDescriptors(releases, {
          ...select(["read"]),
          ...other.select(["read"]),
        }),
      /same worker server name/u,
    );
    assert.throws(
      () =>
        importedCodexPluginDescriptors(
          { [id]: release },
          select(["read"], "cs_source", "all_actions"),
        ),
      /per-tool approval overrides/u,
    );
  });
}
