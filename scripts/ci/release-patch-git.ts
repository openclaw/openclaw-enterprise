import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { field, integerPattern, repository, shaPattern } from "./container-release/metadata.ts";
import type { renderChangelog } from "./release-changelog.ts";

const chartPath = "deploy/helm/openclaw-enterprise/Chart.yaml";

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).trimEnd();
}

export function readReleaseVersion(manifest: string, chart: string): string {
  const version = field(JSON.parse(manifest), "version");
  assert.ok(typeof version === "string");
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
  assert.deepEqual(
    chart.match(/^(?:version|appVersion):.*$/gmu)?.sort(),
    [`appVersion: "${version}"`, `version: ${version}`],
    "Chart version and appVersion must match the root package version.",
  );
  return version;
}

// Work from Git objects and a private index. Never change the trusted tooling checkout.
function treeWithFiles(base: string, files: [string, string][]) {
  const temp = mkdtempSync(join(tmpdir(), "oce-patch-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, "index") };
    const index = (...args: string[]) =>
      execFileSync("git", args, { env, encoding: "utf8" }).trim();
    index("read-tree", base);
    for (const [path, input] of files) {
      const entry = index("ls-files", "--stage", "--", path);
      if (entry) {
        assert.match(entry, /^100644 /u);
      }
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        input,
        encoding: "utf8",
      });
      index("update-index", "--add", "--cacheinfo", `100644,${blob.trim()},${path}`);
    }
    return index("write-tree");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Preserve formatting and unrelated fields, including nested packages with their own versions.
function bumpManifest(manifest: string, next: string) {
  for (const match of manifest.matchAll(/(?<="version"\s*:\s*")[0-9.]+(?=")/gu)) {
    const candidate =
      manifest.slice(0, match.index) + next + manifest.slice(match.index + match[0].length);
    if (field(JSON.parse(candidate), "version") === next) {
      return candidate;
    }
  }
  throw new Error("Could not update the root package version.");
}

export function patchBranch(version: string) {
  return `release-patch-${version}`;
}

export function planPatch(base: string) {
  assert.match(base, shaPattern);
  const read = (path: string) =>
    execFileSync("git", ["cat-file", "blob", `${base}:${path}`], { encoding: "utf8" });
  const manifest = read("package.json");
  const chart = read(chartPath);
  const version = readReleaseVersion(manifest, chart);
  const next = version.replace(/\d+$/u, (patch) => String(BigInt(patch) + 1n));
  const nextManifest = bumpManifest(manifest, next);
  const nextChart = chart
    .replace(/^version: .*$/mu, `version: ${next}`)
    .replace(/^appVersion: .*$/mu, `appVersion: "${next}"`);
  assert.equal(readReleaseVersion(nextManifest, nextChart), next);
  return {
    version,
    next,
    branch: patchBranch(next),
    tree: treeWithFiles(base, [
      ["package.json", nextManifest],
      [chartPath, nextChart],
    ]),
  };
}

export function createPatch(base: string, runId: string) {
  assert.match(runId, integerPattern);
  const { branch, version, next, tree } = planPatch(base);
  verifyPatchBase(base, version);
  const source = pushBranch(base, branch, tree, `Bump OCE to ${next} for release run ${runId}`);
  return { source, branch, next };
}

export function readChangelogIndex(source: string) {
  assert.match(source, shaPattern);
  const entry = git("ls-tree", source, "--", "CHANGELOG.md");
  assert.match(entry, /^(?:100644 blob |$)/u);
  return entry
    ? execFileSync("git", ["cat-file", "blob", `${source}:CHANGELOG.md`], { encoding: "utf8" })
    : "";
}

// Keep the published branch immutable. Only the PR branch contains the notes.
export function createCloseout(
  source: string,
  version: string,
  notes: Awaited<ReturnType<typeof renderChangelog>>,
) {
  assert.match(source, shaPattern);
  assert.match(version, /^\d+\.\d+\.\d+$/u);
  const branch = `release-closeout-${version}`;
  const page = `CHANGELOG/${version}.md`;
  const record = `CHANGELOG/records/${version}.md`;
  for (const dir of ["CHANGELOG", "CHANGELOG/records"]) {
    assert.match(git("ls-tree", source, "--", dir), /^(?:040000 tree |$)/u);
  }
  assert.equal(
    git("ls-tree", source, "--", page, record),
    "",
    "Release notes or record already exist.",
  );
  const tree = treeWithFiles(source, [
    [page, notes.page],
    [record, notes.record],
    ["CHANGELOG.md", notes.index],
  ]);
  const head = pushBranch(source, branch, tree, `chore(release): add OCE ${version} changelog`);
  return { branch, head };
}

function pushBranch(base: string, branch: string, tree: string, message: string) {
  const ref = `refs/heads/${branch}`;
  const url = git("remote", "get-url", "--push", "--all", "origin");
  assert.ok(
    !url.includes("\n") &&
      (isAbsolute(url) ||
        url.startsWith("file:///") ||
        url === `https://github.com/${repository}` ||
        url === `https://github.com/${repository}.git`),
    "Unexpected release branch destination.",
  );
  if (url.startsWith("https://")) {
    assert.ok(process.env.GH_TOKEN, "A workflow token is required to create the release branch.");
  }
  const remote = (...args: string[]) =>
    git(
      "-c",
      "credential.helper=",
      "-c",
      "credential.https://github.com.helper=!gh auth git-credential",
      ...args,
    );
  assert.equal(
    remote("ls-remote", "--heads", url, ref),
    "",
    `Release branch ${branch} already exists.`,
  );
  const source = git(
    "-c",
    "user.name=github-actions[bot]",
    "-c",
    "user.email=41898282+github-actions[bot]@users.noreply.github.com",
    "commit-tree",
    tree,
    "-p",
    base,
    "-m",
    message,
  );
  // Concurrent runs produce sibling commits. A normal push rejects a competing bump.
  const result = remote("push", "--porcelain", "origin", `${source}:${ref}`);
  assert.ok(result.includes(`*\t${source}:${ref}\t`), "Expected to create a new release branch.");
  return source;
}

// The branch reserves this version even after publication, until main catches up.
export function verifyPatchBase(base: string, version?: string) {
  git("fetch", "--no-tags", "origin", "refs/heads/main");
  const tip = git("rev-parse", "FETCH_HEAD");
  git("merge-base", "--is-ancestor", base, tip);
  if (version && tip !== base) {
    const current = readReleaseVersion(
      git("show", tip + ":package.json"),
      git("show", tip + ":" + chartPath),
    );
    assert.equal(current, version, "Another version bump landed on main.");
  }
}
