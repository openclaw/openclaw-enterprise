import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  inspectPluginPackage,
  listPluginMarketplaceEntries,
  marketplaceIndex,
  marketplacePackageRoots,
  packPluginArchive,
  readSkillDocument,
} from "../../apps/controller/src/drivers/plugin/import-package.ts";

// GitHub archives contain one wrapping directory, including for a plugin at repository root.
async function marketplace(t: TestContext, files: Record<string, string>, withLink = false) {
  const root = await mkdtemp(join(tmpdir(), "oce-marketplace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const wrapper = "library-1234abcd";
  for (const [path, contents] of Object.entries(files)) {
    const file = join(root, wrapper, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }
  if (withLink) {
    await symlink("marketplace.json", join(root, wrapper, "alias"));
  }
  const { stdout } = await promisify(execFile)("tar", ["-czf", "-", "-C", root, wrapper], {
    encoding: "buffer",
  });
  return stdout;
}

test("Codex catalog art stays local and binary skill icons stay out of deployed files", async (t) => {
  const document = "---\ndescription: Plan a trip.\n---\n# Travel";
  const files = {
    "skills/plan/SKILL.md": document,
    "skills/plan/agents/openai.yaml": "interface:\n  icon_small: ./assets/plan.png",
    "skills/plan/assets/plan.png": "PNG\0image",
    "assets/logo.svg": "<svg/>",
  };
  async function inspect(ui: object) {
    return inspectPluginPackage(
      await marketplace(t, {
        ...files,
        ".codex-plugin/plugin.json": JSON.stringify({
          name: "travel",
          author: { name: "Example" },
          interface: ui,
        }),
      }),
    );
  }
  const release = await inspect({
    displayName: "Travel",
    defaultPrompt: "Plan my trip",
    logo: "./assets/logo.svg",
    logoDark: "./assets/logo.svg",
    screenshots: [
      "../assets/logo.svg",
      "https://example.org/remote.png",
      ...Array<string>(4).fill("./missing.svg"),
      "./assets/logo.svg",
      "assets/logo.svg",
    ],
  });
  const logo =
    "data:image/svg+xml;base64," + Buffer.from(files["assets/logo.svg"]).toString("base64");
  assert.deepEqual(release.presentation, {
    displayName: "Travel",
    developerName: "Example",
    prompts: ["Plan my trip"],
    logo,
    screenshots: [logo],
    skillIcons: {
      plan:
        "data:image/png;base64," +
        Buffer.from(files["skills/plan/assets/plan.png"]).toString("base64"),
    },
  });
  assert.equal(release.digest, (await inspect({})).digest);
  assert.deepEqual(
    release.skills[0]?.files.map((f) => f.path),
    ["SKILL.md", "agents/openai.yaml"],
  );
  assert.deepEqual(readSkillDocument(document), {
    description: "Plan a trip.",
    instructions: "# Travel",
  });
  const invalid = "---\nname: [\n---\n# Travel";
  assert.deepEqual(readSkillDocument(invalid), { instructions: invalid });
});

test("marketplace listing isolates broken entries and preserves the selected package identity", async (t) => {
  const archive = await marketplace(t, {
    ".agents/plugins/marketplace.json": JSON.stringify({
      plugins: [
        { name: "notes", source: { source: "local", path: "./" } },
        { name: "external", source: { source: "url", url: "https://example.org/external" } },
        { name: "escape", source: "./../other" },
        { name: "missing", source: "./not-in-repo" },
        { name: "repeated", source: "./a" },
        { name: "repeated", source: "./b" },
        { name: "wrong", source: "./wrong" },
        { name: "broken", source: "./broken" },
        null,
        { name: "portable", source: "./shared" },
      ],
    }),
    ".codex-plugin/plugin.json": JSON.stringify({ name: "notes", description: "Write notes." }),
    "skills/write/SKILL.md": "---\ndescription: Write a note.\n---\nWrite a note.\n",
    "wrong/.codex-plugin/plugin.json": JSON.stringify({ name: "different" }),
    "broken/.codex-plugin/plugin.json": "{",
    "shared/plugin.json": JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "shared",
    }),
    "shared/.claude-plugin/plugin.json": JSON.stringify({ name: "client-overlay" }),
    "shared/skills/plan/SKILL.md": "---\nname: plan\ndescription: Plan the day.\n---\n",
    "shared/skills/Review/SKILL.md": "---\nname: Review\ndescription: Review plans.\n---\n",
  });
  const { entries: rows, standalone } = await listPluginMarketplaceEntries(archive);
  assert.equal(standalone, true);
  assert.equal(rows.length, 10);
  assert.deepEqual(
    rows.filter((row) => row.available),
    [
      { name: "notes", available: true, description: "Write notes." },
      { name: "portable", available: true },
    ],
  );
  assert.deepEqual(
    rows.slice(1, 9).map((row) => row.name),
    ["external", "escape", "missing", "repeated", "repeated", "wrong", "broken", "Entry 9"],
  );
  assert.equal(
    rows[1]?.unavailableReason,
    "This marketplace entry requires a separate package. Upload the resolved package to inspect it.",
  );
  for (const row of rows.slice(1, 9)) {
    assert.ok(row.unavailableReason);
    await assert.rejects(inspectPluginPackage(archive, row.name), {
      message: row.unavailableReason,
    });
  }
  const root = await inspectPluginPackage(archive, "notes");
  assert.equal(root.format, "codex");
  assert.deepEqual(
    root.skills.map(({ name }) => name),
    ["write"],
  );
  const shared = await inspectPluginPackage(archive, "portable");
  assert.equal(shared.format, "agent-plugins");
  assert.equal(shared.name, "shared");
  assert.equal(shared.marketplaceEntry, "portable");
  assert.deepEqual(
    shared.skills.map(({ name }) => name),
    ["plan"],
  );
});

test("Claude and portable indexes resolve local sources without following remote entries", async (t) => {
  const plugins = [
    { name: "guide", source: "./guide", description: "Read the guide." },
    { name: "remote", source: "https://example.org/remote" },
    { name: "absent", source: "./absent" },
  ];
  for (const index of [".claude-plugin/marketplace.json", "marketplace.json"]) {
    const archive = await marketplace(t, {
      [index]: JSON.stringify({ plugins }),
      "guide/.claude-plugin/plugin.json": JSON.stringify({ name: "guide" }),
      "guide/skills/check/SKILL.md": "Check the guide.",
    });
    const { entries: rows } = await listPluginMarketplaceEntries(archive);
    assert.deepEqual(rows[0], { name: "guide", available: true, description: "Read the guide." });
    assert.deepEqual(
      rows.map((row) => row.available),
      [true, false, false],
    );
    await assert.rejects(inspectPluginPackage(archive, "absent"), /directory is missing/);
    const guide = await inspectPluginPackage(archive, "guide");
    assert.equal(guide.format, "claude");
    assert.equal(guide.skills[0]?.name, "check");
  }
});

test("uploaded indexes use preview precedence and reject ambiguous entries and links", async (t) => {
  const index = (...names: string[]) =>
    JSON.stringify({ plugins: names.map((name) => ({ name, source: "./" + name })) });
  const files = {
    "marketplace.json": index("fallback"),
    ".claude-plugin/marketplace.json": index("guide", "both"),
    ".agents/plugins/marketplace.json": index("notes", "both"),
    "guide/skills/guide/SKILL.md": "Read the guide.",
    "notes/.codex-plugin/plugin.json": JSON.stringify({ name: "notes" }),
  };
  const archive = await marketplace(t, files);
  const { entries } = await listPluginMarketplaceEntries(archive);
  assert.deepEqual(
    entries.filter((entry) => entry.available).map(({ name }) => name),
    ["notes", "guide"],
  );
  assert.equal(entries.length, 4);
  await assert.rejects(inspectPluginPackage(archive, "both"), /ambiguous/);
  const linked = await marketplace(t, files, true);
  await assert.rejects(listPluginMarketplaceEntries(linked), /link or a special file/);
});

test("a selected GitHub package has identical review bytes across archive orderings", async () => {
  const path = ".agents/plugins/marketplace.json";
  const index = JSON.stringify({
    plugins: [
      { name: "billing", source: { source: "local", path: "./plugins/billing" } },
      { name: "outside", source: { source: "git-subdir", path: "./plugins/billing" } },
      { name: "traversal", source: "./plugins/../other" },
      { name: "duplicate", source: "./one" },
      { name: "duplicate", source: "./two" },
      { name: "root", source: "." },
    ],
  });
  const { select } = marketplaceIndex(path, Buffer.from(index));
  const resolve = (name: string) => select(name).dir;
  assert.deepEqual(
    marketplacePackageRoots(path, Buffer.from(index)),
    new Set(["plugins/billing/", ""]),
  );
  assert.equal(resolve("billing"), "plugins/billing/");
  assert.equal(resolve("root"), "");
  assert.throws(() => resolve("outside"), /separate package/);
  assert.throws(() => resolve("traversal"), /unsafe relative path/);

  // Like the Stripe package, this manifest declares a skill root and uses the default MCP file.
  const file = (body: string, executable = false) => ({ bytes: Buffer.from(body), executable });
  const instruction = "plugins/billing/skills/upgrade/SKILL.md";
  const skillText = "---\ndescription: Review the upgrade guide.\n---\nReview the upgrade guide.\n";
  const files = new Map([
    [path, file(index)],
    ["plugins/billing/.codex-plugin/plugin.json", file('{"name":"billing","skills":"./skills"}')],
    [instruction, file(skillText)],
    [
      "plugins/billing/.mcp.json",
      file('{"mcpServers":{"billing":{"type":"http","url":"https://billing.example.org"}}}'),
    ],
  ]);
  const first = await packPluginArchive(files);
  const second = await packPluginArchive(new Map([...files].reverse()));
  assert.deepEqual(first, second);
  const reviewed = await inspectPluginPackage(first, "billing");
  assert.deepEqual(
    reviewed.skills.map((skill) => skill.name),
    ["upgrade"],
  );
  assert.deepEqual(reviewed.mcpServers, [{ name: "billing", url: "https://billing.example.org/" }]);

  files.set("plugins/billing/skills/upgrade/tools/read", file("read\0data", true));
  const updated = await inspectPluginPackage(await packPluginArchive(files), "billing");
  assert.notEqual(updated.digest, reviewed.digest);
  assert.deepEqual(updated.skills[0]?.files[1], {
    path: "tools/read",
    contentBase64: Buffer.from("read\0data").toString("base64"),
    executable: true,
  });
});

test("selective archive packing enforces limits even for highly compressible files", async () => {
  const file = { bytes: Buffer.alloc(16 * 1024 * 1024), executable: false };
  // Two 16 MiB file bodies fit the byte budget exactly, but the archive headers do not.
  await assert.rejects(
    packPluginArchive(
      new Map([
        ["one", file],
        ["two", file],
      ]),
    ),
    /32 MiB/,
  );
  await assert.rejects(
    packPluginArchive(new Map(), new Set(Array.from({ length: 4097 }, (_, i) => `dir-${i}`))),
    /archive entry/,
  );
  await assert.rejects(packPluginArchive(new Map([["../outside", file]])), /unsafe relative path/);
});

test("repeated Claude paths retain one skill and the last server declaration wins", async (t) => {
  const archive = await marketplace(t, {
    ".claude-plugin/plugin.json": JSON.stringify({
      name: "notes",
      skills: ["./skills", "././skills/"],
      mcpServers: [
        "./servers.json",
        { notes: { type: "http", url: "https://example.org/other" } },
        "././servers.json",
      ],
    }),
    "skills/write/SKILL.md": "Write notes.",
    "skills/bad/SKILL.md": "---\nname: toolkit/web\n---\nInvalid name.",
    "skills/first/SKILL.md": "---\nname: read\n---\nFirst version.",
    "skills/second/SKILL.md": "---\nname: read\n---\nSecond version.",
    "servers.json": JSON.stringify({
      description: "CRM and notes",
      mcpServers: {
        notes: { type: "http", url: "https://example.org/mcp" },
        "My CRM": { type: "streamable-http", url: "https://example.org/crm" },
        restricted: { type: "http", url: "https://example.org/team", enabled_tools: ["read"] },
      },
    }),
  });
  const release = await inspectPluginPackage(archive);
  assert.deepEqual(
    release.skills.map((skill) => skill.name),
    ["write"],
  );
  assert.deepEqual(release.mcpServers, [
    { name: "My CRM", url: "https://example.org/crm" },
    { name: "notes", url: "https://example.org/mcp" },
  ]);
  assert.deepEqual(
    release.unsupported.map(({ component }) => component),
    ["skill:bad", "skill:read", "mcp:restricted"],
  );
});

test("MCP declarations share one budget across files even when server names overlap", async (t) => {
  const servers = JSON.stringify(
    Object.fromEntries(Array.from({ length: 2049 }, (_, i) => ["server" + i, {}])),
  );
  const archive = await marketplace(t, {
    ".claude-plugin/plugin.json": JSON.stringify({
      name: "notes",
      mcpServers: ["./one.json", "./two.json"],
    }),
    "one.json": servers,
    "two.json": servers,
  });
  await assert.rejects(inspectPluginPackage(archive), /at most 4096 MCP servers/);
});
