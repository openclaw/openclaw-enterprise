import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { repository, shaPattern } from "./container-release/metadata.ts";

const repo = `https://github.com/${repository}`;

function commitLink(sha: string) {
  return `[${sha.slice(0, 12)}](${repo}/commit/${sha})`;
}

// Treat subjects as text, including Markdown links, mentions and HTML.
function plainText(title: string) {
  return title
    .replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu, " ")
    .trim()
    .replace(
      /^[+-]|(?<=^\d{1,9})[.)]|[\\`*_[\]~|<>@#&!]|:(?=\/\/)|(?<=www)\./giu,
      (ch) => `&#${ch.charCodeAt(0)};`,
    );
}

function change(subject: string, body: string) {
  const merge = /^Merge pull request #(\d+)(?: from .+|: (.+))$/u.exec(subject);
  if (merge) {
    return { pr: merge[1], title: merge[2] || body.trim().split("\n")[0] || subject };
  }
  const squash = / \(#(\d+)\)$/u.exec(subject);
  return { pr: squash?.[1], title: squash ? subject.slice(0, squash.index) : subject };
}

function releaseMetadata(title: string) {
  return (
    /^Bump OCE to \d+\.\d+\.\d+ for release run \d+$/u.test(title) ||
    /^chore\(release\): (?:record OCE \d+\.\d+\.\d+ on main|add OCE \d+\.\d+\.\d+ changelog)$/u.test(
      title,
    )
  );
}

export function renderChangelog({
  version,
  source,
  previous,
  index,
}: {
  version: string;
  source: string;
  previous: string;
  index: string;
}) {
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  assert.match(source, shaPattern);
  const heading = "# Changelog";
  const entries = index.replace(/^# Changelog(?:\r?\n|$)/u, "").trim();
  assert.match(previous, shaPattern);
  // A prior patch may be a sibling of the current release after a squash merge.
  execFileSync("git", ["merge-base", previous, source]);

  // Only follow the pinned release line. A merge represents the entire topic branch.
  const fields = execFileSync(
    "git",
    ["log", "--first-parent", "-z", "--format=%H%x00%s%x00%b", `${previous}..${source}`, "--"],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  ).split("\0");
  const groups = [
    { heading: "Features", types: ["feat"] },
    { heading: "Fixes", types: ["fix"] },
    { heading: "Documentation", types: ["docs"] },
    { heading: "Maintenance", types: ["build", "chore", "ci", "test"] },
    { heading: "Other changes", types: [] },
  ].map((group) => ({ ...group, items: new Array<string>() }));
  const seen = new Set<string>();
  for (let i = 0; i < fields.length - 1; i += 3) {
    const sha = fields[i]!;
    const { pr, title } = change(fields[i + 1]!, fields[i + 2]!);
    if (releaseMetadata(title) || (pr && seen.has(pr))) {
      continue;
    }
    if (pr) {
      seen.add(pr);
    }
    const link = pr ? `[#${pr}](${repo}/pull/${pr})` : commitLink(sha);
    const type = /^(\w+)(?:\([^)]+\))?!?:/u.exec(title)?.[1]?.toLowerCase() ?? "";
    const group = groups.find(({ types }) => !types.length || types.includes(type))!;
    group.items.push(`- ${plainText(title) || "Untitled change"} (${link})`);
  }

  const page = [`# OCE ${version}`, `Released from ${commitLink(source)}.`];
  for (const { heading, items } of groups) {
    if (items.length) {
      page.push(`## ${heading}`, items.join("\n"));
    }
  }
  if (groups.every(({ items }) => !items.length)) {
    page.push("No changes since the previous release.");
  }

  const label = `- [${version}](CHANGELOG/${version}.md)`;
  const row = `${label} · ${commitLink(source)}`;
  const existing = entries.split("\n").find((line) => line.startsWith(label));
  assert.ok(!existing || existing === row, "This version already records another release source.");
  return {
    page: page.join("\n\n") + "\n",
    index: existing ? index : [heading, "", row, ...(entries ? [entries] : []), ""].join("\n"),
  };
}
