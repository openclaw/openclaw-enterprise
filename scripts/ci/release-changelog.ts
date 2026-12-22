import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { repository, shaPattern } from "./container-release/metadata.ts";
import { draftNarrative, type EditorialChange } from "./release-changelog-llm.ts";
import { pullContexts } from "./release-pr-context.ts";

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

async function inventory(previous: string, source: string) {
  // A prior patch can be a sibling of the current release after a squash merge.
  execFileSync("git", ["merge-base", previous, source]);
  const fields = execFileSync(
    "git",
    [
      "log",
      "--first-parent",
      "-z",
      "--format=%H%x00%s%x00%b%x00%an%x00%(trailers:key=Co-authored-by,valueonly)",
      `${previous}..${source}`,
      "--",
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  ).split("\0");
  const changes = [];
  const numbers = new Set<string>();
  for (let i = 0; i < fields.length - 1; i += 5) {
    const sha = fields[i]!;
    const { pr, title } = change(fields[i + 1]!, fields[i + 2]!);
    if (releaseMetadata(title)) {
      continue;
    }
    if (pr) {
      numbers.add(pr);
    }
    const author = fields[i + 3]!;
    const coauthors = fields[i + 4]!.split("\n")
      .map((name) => name.split("<", 1)[0]!.trim())
      .filter((name) => name && name !== author);
    changes.push({ sha, pr, title, author, coauthors });
  }
  const contexts = await pullContexts(numbers);
  const seen = new Set<string>();
  return changes.flatMap((item) => {
    const { sha, pr } = item;
    const context = pr ? contexts.get(pr) : undefined;
    if (!pr || context === null || (context && context.sha !== sha)) {
      return [{ ...item, pr: undefined, link: commitLink(sha), context: undefined }];
    }
    if (seen.has(pr)) {
      return [];
    }
    seen.add(pr);
    return [{ ...item, link: `[#${pr}](${repo}/pull/${pr})`, context }];
  });
}

// This second view limits editorial candidates only. The record always uses the full range.
function productChanges(previous: string, source: string, imagesOnly: boolean) {
  const internal = [
    ".github",
    ".agents",
    "docs",
    "specs",
    "tests",
    "scripts/ci",
    "scripts/docs-site",
  ];
  if (imagesOnly) {
    internal.push(
      "deploy/helm",
      "internal/occdev",
      "internal/occcli",
      "internal/occclient",
      "cmd/occ",
    );
  }
  return new Set(
    execFileSync(
      "git",
      [
        "log",
        "--first-parent",
        "--format=%H",
        `${previous}..${source}`,
        "--",
        ".",
        ...internal.map((dir) => `:(exclude)${dir}/**`),
      ],
      { encoding: "utf8" },
    ).split("\n"),
  );
}

const areasByTopic = [
  [
    "Permissions and access",
    /\b(?:permissions?|access|grants?|iam|auth(?:orization|entication)?|shar(?:e|ing)|credentials?|roles?|sign[- ]in)\b/iu,
  ],
  ["Console", /\b(?:console|UI|dashboard|browser)\b/iu],
  ["Operations", /\b(?:trac(?:e[sd]?|ing)|telemetry|audit|logs?|metrics|monitoring)\b/iu],
  ["Deployment", /\b(?:helm|kubernetes|deploy\w*|installation|upgrade\w*|setup)\b/iu],
  ["Agents and Gateways", /\b(?:agents?|skills?|gateways?|chat|harness|plugins?|sessions?)\b/iu],
] as const;

function area(title: string) {
  return areasByTopic.find(([, pattern]) => pattern.test(title))?.[0];
}

function sentence(text: string) {
  const result = text
    .replace(/^let people /iu, "You can let people ")
    .replace(/^let (operators|users|administrators) /iu, "$1 can ")
    .replace(/^./u, (first) => first.toUpperCase());
  return plainText(/[.!?]$/u.test(result) ? result : result + ".");
}

function count(n: number, unit: string) {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function fallbackNotes(changes: EditorialChange[]) {
  const page: string[] = [];
  const highlights: string[] = [];
  const areas = new Map<string, Map<string, string[]>>();
  for (const { title, link, impact, summary, type } of changes) {
    const outcome = impact || summary;
    const group = area(title) ?? area(outcome) ?? "Other changes";
    const stories = areas.get(group) ?? new Map<string, string[]>();
    areas.set(group, stories);
    const line = sentence(outcome);
    const links = stories.get(line) ?? [];
    links.push(link);
    stories.set(line, links);
    if (
      type === "feat" &&
      impact &&
      highlights.length < 5 &&
      links.length === 1 &&
      sentence(summary) !== line
    ) {
      highlights.push(`- ${sentence(summary)}`);
    }
  }

  if (highlights.length) {
    page.push("## Highlights", highlights.join("\n"));
  }
  for (const [heading, stories] of areas) {
    page.push(
      `## ${heading}`,
      [...stories].map(([line, links]) => `- ${line} ${links.join(", ")}`).join("\n"),
    );
  }
  return page;
}

export async function renderChangelog({
  version,
  source,
  previous,
  index,
  imagesOnly,
  provider,
}: {
  version: string;
  source: string;
  previous: string;
  index: string;
  imagesOnly: boolean;
  provider?: { apiKey: string; model: string };
}) {
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  assert.match(source, shaPattern);
  assert.match(previous, shaPattern);
  const changes = await inventory(previous, source);
  const candidates = productChanges(previous, source, imagesOnly);
  const authors = new Set<string>();
  const rows: string[] = [];
  const editorial: EditorialChange[] = [];
  for (const { sha, title: subject, author, coauthors, link, context } of changes) {
    const names = new Set([author, ...coauthors]);
    const credits: string[] = [];
    for (const name of names) {
      const login = name === author ? context?.author : undefined;
      if (!login && (!name || name.includes("@"))) {
        continue;
      }
      if (login || !name.endsWith("[bot]")) {
        authors.add((login || name).toLowerCase());
      }
      credits.push(login ? `[@${login}](https://github.com/${login})` : plainText(name));
    }
    const byline = credits.length ? ` · ${credits.join(", ")}` : "";
    rows.push(`- ${link} ${plainText(subject) || "Untitled change"}${byline}`);

    const title = context?.title || subject;
    const prefix = /^(\w+)(?:\([^)]+\))?!?:\s*/u.exec(title);
    const type = prefix?.[1]?.toLowerCase() ?? "";
    if (
      !candidates.has(sha) ||
      ["build", "chore", "ci", "docs", "refactor", "style", "test"].includes(type)
    ) {
      continue;
    }
    const summary = title.slice(prefix?.[0].length ?? 0).trim();
    if (!summary) {
      continue;
    }
    editorial.push({
      sha,
      title,
      link,
      description: context?.description ?? "",
      type,
      summary,
      impact: context?.impact || "",
    });
  }

  const pulls = changes.filter((change) => change.pr).length;
  const scale = [
    count(pulls, "pull request"),
    count(changes.length - pulls, "direct commit"),
    count(authors.size, "contributor"),
  ].join(", ");
  const page = [
    `# OCE ${version}`,
    `${imagesOnly ? "Images only" : "Full release"} · ${commitLink(source)} · [Contribution record](records/${version}.md)`,
    scale + ".",
  ];
  const narrative = await draftNarrative(
    editorial,
    { version, imagesOnly, previous, source },
    provider,
  );
  const status = narrative
    ? "AI-assisted release notes. Verify claims and upgrade guidance."
    : editorial.length
      ? "Used the rule-based fallback for release notes. Check upgrade guidance."
      : "No product changes qualified for a narrative.";
  if (narrative) {
    page.push(...narrative);
  } else if (editorial.length) {
    page.push(...fallbackNotes(editorial));
  } else {
    page.push(
      changes.length
        ? "See the contribution record for changes in this release."
        : "No changes since the previous release.",
    );
  }
  const record = [
    `# OCE ${version} contribution record`,
    `[Release notes](../${version}.md) · Changes after ${commitLink(previous)} through ${commitLink(source)}.`,
    scale + ".",
    rows.join("\n"),
  ].filter(Boolean);

  const heading = "# Changelog";
  const entries = index.replace(/^# Changelog(?:\r?\n|$)/u, "").trim();
  const label = `- [${version}](CHANGELOG/${version}.md)`;
  const row = `${label} · ${commitLink(source)} · [Contributions](CHANGELOG/records/${version}.md)`;
  const existing = entries.split("\n").find((line) => line.startsWith(label));
  assert.ok(!existing || existing === row, "This version already records another release source.");
  return {
    status,
    page: page.join("\n\n") + "\n",
    record: record.join("\n\n") + "\n",
    index: existing ? index : [heading, "", row, ...(entries ? [entries] : []), ""].join("\n"),
  };
}
