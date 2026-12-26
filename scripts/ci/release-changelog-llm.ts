import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

import { field } from "./container-release/metadata.ts";

export type EditorialChange = {
  sha: string;
  title: string;
  description: string;
  link: string;
  summary: string;
  type: string;
  impact: string;
};

const sections = ["Highlights", "Before upgrading", "Changes", "Fixes"];
// Resolve the reviewed skill beside the workflow tooling, never from the release checkout.
const editorialRules = new URL(
  "../../.agents/skills/oce-changelog/references/editorial.md",
  import.meta.url,
);

const format = {
  type: "json_schema",
  name: "release_notes",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["entries"],
    properties: {
      entries: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["section", "text", "sources"],
          properties: {
            section: { type: "string", enum: sections },
            text: { type: "string" },
            sources: { type: "array", items: { type: "integer" } },
          },
        },
      },
    },
  },
};

// Keep only guide additions from this change that survived at the release cutoff.
// A later docs-only correction can remove a step without changing product files.
function guideAdditions(from: string, to: string) {
  const diff = execFileSync(
    "git",
    [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-prefix",
      "-U0",
      from,
      to,
      "--",
      "docs/guides/*.md",
    ],
    { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] },
  );
  let path = "";
  const lines = new Map<string, string>();
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      path = line.slice(4);
    } else if (line.startsWith("+") && line.slice(1).trim()) {
      lines.set(path + "\0" + line, line.slice(1).trim());
    }
  }
  return lines;
}

function readEntries(response: unknown, changes: EditorialChange[], upgrades: Set<number>) {
  const output = field(response, "output");
  if (field(response, "status") !== "completed" || !Array.isArray(output)) {
    return;
  }
  const messages = output.filter((item) => field(item, "type") === "message");
  const content = field(messages[0], "content");
  if (
    messages.length !== 1 ||
    !Array.isArray(content) ||
    content.length !== 1 ||
    field(content[0], "type") !== "output_text"
  ) {
    return;
  }
  const json = field(content[0], "text");
  const entries = typeof json === "string" && field(JSON.parse(json), "entries");
  if (!Array.isArray(entries) || entries.length > changes.length * 3) {
    return;
  }

  const covered = new Set<number>();
  const grouped = new Map(sections.map((section) => [section, [] as string[]]));
  for (const entry of entries) {
    const section = field(entry, "section");
    const text = field(entry, "text");
    const ids = field(entry, "sources");
    const bullets = typeof section === "string" && grouped.get(section);
    if (
      !bullets ||
      (section === "Highlights" && bullets.length >= 5) ||
      typeof text !== "string" ||
      text.length > 360 ||
      !/^[\p{L}\p{N}]/u.test(text) ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@#&[\]`*|~\\]|:\/\/|www\.|(?:javascript|data|mailto):/iu.test(
        text,
      ) ||
      !Array.isArray(ids) ||
      !ids.length ||
      new Set(ids).size !== ids.length
    ) {
      return;
    }
    const links = [];
    for (const id of ids) {
      if (typeof id !== "number" || !Number.isInteger(id) || id < 1 || id > changes.length) {
        return;
      }
      if (section === "Before upgrading" && !upgrades.has(id)) {
        return;
      }
      if (section === "Changes" || section === "Fixes") {
        if (covered.has(id)) {
          return;
        }
        covered.add(id);
      }
      links.push(changes[id - 1]!.link);
    }
    bullets.push(`- ${text.trim()} ${links.join(", ")}`);
  }
  if (covered.size !== changes.length) {
    return;
  }
  return [...grouped].flatMap(([name, lines]) =>
    lines.length ? [`## ${name}`, lines.join("\n")] : [],
  );
}

export async function draftNarrative(
  changes: EditorialChange[],
  release: { version: string; imagesOnly: boolean; previous: string; source: string },
  provider: { apiKey: string; model: string } | undefined,
) {
  if (
    !provider?.apiKey.trim() ||
    !provider.model.trim() ||
    !changes.length ||
    changes.length > 100
  ) {
    return;
  }
  try {
    const instructions =
      readFileSync(editorialRules, "utf8").trim() +
      "\n\nUse plain text without Markdown, links, issue numbers or credits. " +
      "Return numeric IDs only in sources. For Before upgrading, use only changes marked upgradeEvidence.";
    const final = guideAdditions(release.previous, release.source);
    const upgrades = new Set<number>();
    const input = JSON.stringify({
      version: release.version,
      imagesOnly: release.imagesOnly,
      changes: changes.map(({ sha, title, description }, i) => {
        const id = i + 1;
        const guide = final.size
          ? [...guideAdditions(sha + "^", sha)]
              .filter(([key]) => final.has(key))
              .map(([, line]) => line)
              .join(" ")
              .slice(0, 3500)
          : "";
        const upgradeEvidence = /\b(?:upgrad\w*|migrat\w*|breaking changes?)\b/iu.test(guide);
        if (upgradeEvidence) {
          upgrades.add(id);
        }
        return { id, title, description, guide, upgradeEvidence };
      }),
    });
    if (Buffer.byteLength(input) > 120_000) {
      return;
    }
    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: { Authorization: `Bearer ${provider.apiKey}`, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(180_000),
      body: JSON.stringify({
        model: provider.model.trim(),
        store: false,
        instructions,
        input,
        reasoning: { effort: "high" },
        max_output_tokens: 24000,
        text: { format },
      }),
    });
    if (response.ok) {
      return readEntries(await response.json(), changes, upgrades);
    }
  } catch {
    // Never log provider errors, prompts or credentials. Publication already succeeded.
  }
}
