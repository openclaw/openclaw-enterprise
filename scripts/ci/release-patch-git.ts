import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { field, integerPattern, repository, shaPattern } from "./container-release/metadata.ts";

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
function patchTree(base: string, manifest: string, chart: string) {
  const temp = mkdtempSync(join(tmpdir(), "oce-patch-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temp, "index") };
    const index = (...args: string[]) =>
      execFileSync("git", args, { env, encoding: "utf8" }).trim();
    index("read-tree", base);
    for (const [path, input] of [
      ["package.json", manifest],
      [chartPath, chart],
    ] as const) {
      assert.match(index("ls-files", "--stage", "--", path), /^100644 /u);
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        input,
        encoding: "utf8",
      });
      index("update-index", "--cacheinfo", `100644,${blob.trim()},${path}`);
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
    branch: `release/patch-${next}`,
    tree: patchTree(base, nextManifest, nextChart),
  };
}

export function createPatch(base: string, runId: string) {
  assert.match(runId, integerPattern);
  const { branch, next, tree } = planPatch(base);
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
    `Bump OCE to ${next} for release run ${runId}`,
  );
  // Concurrent runs produce sibling commits. A normal push rejects a competing bump.
  const result = remote("push", "--porcelain", "origin", `${source}:${ref}`);
  assert.ok(result.includes(`*\t${source}:${ref}\t`), "Expected to create a new release branch.");
  return { source, branch };
}

export function verifySquash(
  base: string,
  patch: ReturnType<typeof planPatch>,
  merge: string,
): void {
  assert.match(merge, shaPattern);
  // The squash may follow unrelated main commits. Replay the same edit on its actual parent.
  const parent = git("show", "-s", "--format=%P", merge);
  assert.match(parent, shaPattern, "Expected a single-parent squash commit.");
  git("merge-base", "--is-ancestor", base, parent);
  const merged = parent === base ? patch : planPatch(parent);
  assert.equal(merged.version, patch.version, "Another version bump landed first.");
  assert.equal(git("rev-parse", `${merge}^{tree}`), merged.tree, "Unexpected version PR edits.");
}
