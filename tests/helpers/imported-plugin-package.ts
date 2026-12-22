import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import type { TestContext } from "node:test";
import { promisify } from "node:util";

type PluginArchiveEntry = readonly [
  path: string,
  contents: string | Buffer,
  options?: { mode?: number; pax?: Record<string, string>; type?: string; linkname?: string },
];

export async function pluginArchive(files: readonly PluginArchiveEntry[]): Promise<string> {
  const { pack } = createRequire(new URL("../../apps/controller/package.json", import.meta.url))(
    "tar-stream",
  );
  const archive = pack();
  const packed = buffer(archive);
  for (const [name, contents, options] of files) {
    archive.entry({ name, ...options }, contents);
  }
  archive.finalize();
  return (await packed).toString("base64");
}

export async function importedPluginPackage(
  t: TestContext,
  marker: string,
  options: {
    version?: string;
    mcpUrl?: string;
    publicMcp?: boolean;
    secondMcpUrl?: string;
    secondMcpName?: string;
    skillName?: string | null;
    executable?: boolean;
    referencePages?: readonly string[];
  } = {},
): Promise<string> {
  const { mcpUrl, secondMcpUrl, skillName = "import-probe", referencePages = [] } = options;
  const root = await mkdtemp(join(tmpdir(), "oce-plugin-package-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    join(root, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "import-probe",
      version: options.version ?? "1.0.0",
      description: "Read the installed release marker.",
    }),
  );
  const entries = ["plugin.json"];
  if (skillName !== null) {
    const skill = join(root, "skills", skillName);
    await mkdir(join(skill, "references"), { recursive: true });
    const instructions =
      options.executable === false
        ? "Read references/marker.txt beside these instructions and return its contents."
        : "Run the executable scripts/read-marker beside these instructions and return its output.";
    await writeFile(
      join(skill, "SKILL.md"),
      `---\nname: ${skillName}\ndescription: Read the installed release marker from a supporting file.\n---\n${instructions}\n`,
    );
    await writeFile(join(skill, "references", "marker.txt"), marker);
    for (const [index, page] of referencePages.entries()) {
      await writeFile(join(skill, "references", `page-${index}.txt`), page);
    }
    if (options.executable !== false) {
      await mkdir(join(skill, "scripts"));
      await writeFile(
        join(skill, "scripts", "read-marker"),
        '#!/bin/sh\nprintf "IMPORT_SCRIPT_RESULT="\nexec cat "$(dirname "$0")/../references/marker.txt"\n',
        { mode: 0o755 },
      );
    }
    entries.push("skills");
  }
  if (mcpUrl) {
    await writeFile(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: {
          probe: {
            type: "streamable-http",
            url: mcpUrl,
            ...(!options.publicMcp && { headers: { Authorization: "Bearer ${PROBE_BEARER}" } }),
          },
          ...(secondMcpUrl
            ? {
                [options.secondMcpName ?? "secondary"]: {
                  type: "streamable-http",
                  url: secondMcpUrl,
                  headers: { Authorization: "Bearer ${SECONDARY_BEARER}" },
                },
              }
            : {}),
        },
      }),
    );
    entries.push("mcp.json");
  }
  const archive = join(root, "package.tgz");
  await promisify(execFile)("tar", ["-czf", archive, "-C", root, ...entries]);
  return (await readFile(archive)).toString("base64");
}
