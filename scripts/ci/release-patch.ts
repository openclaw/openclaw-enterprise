import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  github,
  githubPages,
  publicationAlias,
  verifyMainSource,
} from "./container-release/admission.ts";
import {
  field,
  integerPattern,
  match,
  releaseWorkflow,
  repository,
  shaPattern,
} from "./container-release/metadata.ts";
import { createPatch, planPatch, verifySquash } from "./release-patch-git.ts";
import { parsePatchProof, verifyReleaseSource, type PatchProof } from "./release-source.ts";

const api = `repos/${repository}`;
const waitMs = 4 * 60 * 60 * 1000;

function requirePull(pull: unknown, source: string, branch: string) {
  const head = field(pull, "head");
  const base = field(pull, "base");
  assert.equal(field(field(head, "repo"), "full_name"), repository);
  assert.equal(field(head, "ref"), branch);
  assert.equal(field(head, "sha"), source, "The release branch changed during review.");
  assert.equal(field(field(base, "repo"), "full_name"), repository);
  assert.equal(field(base, "ref"), "main");
}

// A squash proves that the version was accepted. Its parent can contain
// unrelated commits, so its tree is checked against that parent, not the build.
export async function verifyMergedPatch(env: NodeJS.ProcessEnv) {
  const selected = verifyReleaseSource(env);
  assert.ok(selected, "Missing patch evidence.");
  const { proof, patch } = selected;
  const pull = await github(`${api}/pulls/${proof.pr}`);
  requirePull(pull, proof.source, patch.branch);
  assert.equal(field(pull, "merged"), true);
  assert.equal(field(pull, "merge_commit_sha"), proof.merge);
  const comparison = await github(`${api}/compare/${proof.merge}...main`);
  const status = field(comparison, "status");
  assert.ok(status === "identical" || status === "ahead", "The bump must remain in main history.");
  if (spawnSync("git", ["cat-file", "-e", `${proof.merge}^{commit}`]).status !== 0) {
    execFileSync("git", ["fetch", "--no-tags", "origin", "refs/heads/main"]);
  }
  verifySquash(proof.base, patch, proof.merge);
}

// Read only the small JSON entry from the original workflow's immutable archive.
// Never unpack files into the checkout or evaluate content from an artifact.
export async function loadPatchProof(runId: string, listed?: unknown[]) {
  match(runId, integerPattern);
  const artifacts =
    listed ?? (await githubPages(`${api}/actions/runs/${runId}/artifacts`, "artifacts"));
  const matches = artifacts.filter((item) => field(item, "name") === `release-patch-${runId}-1`);
  if (!matches.length) {
    return undefined;
  }
  assert.equal(matches.length, 1);
  const [artifact] = matches;
  assert.equal(field(artifact, "expired"), false);
  const id = field(artifact, "id");
  assert.ok(typeof id === "number" && Number.isSafeInteger(id) && id > 0);
  const input = execFileSync("gh", ["api", `${api}/actions/artifacts/${id}/zip`], {
    maxBuffer: 65536,
  });
  assert.equal(
    field(artifact, "digest"),
    `sha256:${createHash("sha256").update(input).digest("hex")}`,
  );
  const dir = mkdtempSync(join(tmpdir(), "oce-proof-"));
  try {
    const zip = join(dir, "proof.zip");
    writeFileSync(zip, input);
    return parsePatchProof(
      execFileSync("unzip", ["-p", zip, "patch.json"], { encoding: "utf8", maxBuffer: 16384 }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function branchInputs(env: NodeJS.ProcessEnv) {
  assert.equal(env.BUMP_PATCH, "true");
  assert.equal(env.PUBLISH, "true");
  assert.ok(!env.RECOVERY_RUN_ID);
  match(env.SOURCE_SHA, shaPattern);
  assert.equal(env.SOURCE_SHA, env.GITHUB_WORKFLOW_SHA);
  match(env.GITHUB_RUN_ID, integerPattern);
  return { base: env.SOURCE_SHA, runId: env.GITHUB_RUN_ID };
}

export function previewPatch(env: NodeJS.ProcessEnv) {
  const { base } = branchInputs(env);
  const { version, next } = planPatch(base);
  const mode =
    env.IMAGES_ONLY === "true" ? "Images only. Full Integration is skipped." : "Full release.";
  appendFileSync(
    env.GITHUB_STEP_SUMMARY!,
    `Approve ${version} → ${next} on \`${base}\`. ${mode} Alias \`${publicationAlias(env.IMAGE_TAG)}\`. This run continues after the version PR merges.\n`,
  );
}

async function prepare(env: NodeJS.ProcessEnv) {
  const { base, runId } = branchInputs(env);
  await verifyMainSource(env, releaseWorkflow);
  const { source, branch } = createPatch(base, runId);
  const deadline = Date.now() + waitMs;
  appendFileSync(env.GITHUB_OUTPUT!, `source=${source}\ndeadline=${deadline}\n`);
  appendFileSync(
    env.GITHUB_STEP_SUMMARY!,
    `[Open the version PR](https://github.com/${repository}/compare/main...${branch}?expand=1) and squash merge it before ${new Date(deadline).toISOString()}. Keep head \`${source}\` unchanged. This run will publish from that commit.\n`,
  );
}

async function waitForMerge(env: NodeJS.ProcessEnv) {
  const { base, runId } = branchInputs(env);
  const source = env.PATCH_SOURCE;
  match(source, shaPattern);
  const { next, branch } = planPatch(base);
  const deadline = Number(env.PATCH_DEADLINE);
  assert.ok(Number.isSafeInteger(deadline) && deadline <= Date.now() + waitMs + 60000);
  let pr: number | undefined;
  while (Date.now() < deadline) {
    if (!pr) {
      const pulls = await github(`${api}/pulls?head=openclaw:${branch}&state=all&per_page=100`);
      assert.ok(Array.isArray(pulls));
      const candidates: unknown[] = pulls.filter(
        (item) => field(field(item, "head"), "sha") === source,
      );
      assert.ok(candidates.length <= 1, "Multiple PRs for the release commit.");
      if (candidates.length) {
        const number = field(candidates[0], "number");
        assert.ok(typeof number === "number" && Number.isSafeInteger(number) && number > 0);
        pr = number;
        console.log(`Waiting for version PR #${pr}.`);
      }
    }
    if (pr) {
      const pull = await github(`${api}/pulls/${pr}`);
      requirePull(pull, source, branch);
      if (field(pull, "merged") === true) {
        const merge = field(pull, "merge_commit_sha");
        match(merge, shaPattern);
        assert.ok(Date.now() < deadline, "The release wait expired.");
        const proof: PatchProof = {
          base,
          source,
          merge,
          version: next,
          pr,
          runId,
          workflowSha: base,
          attempt: "1",
          imagesOnly: env.IMAGES_ONLY === "true",
          alias: publicationAlias(env.IMAGE_TAG),
          retry: false,
        };
        const json = JSON.stringify(proof);
        await verifyMergedPatch({ ...env, SOURCE_SHA: source, RELEASE_PATCH_PROOF: json });
        appendFileSync(env.GITHUB_OUTPUT!, `source=${source}\nproof=${json}\n`);
        appendFileSync(
          env.GITHUB_STEP_SUMMARY!,
          `PR #${pr} merged as \`${merge}\`. Building ${next} from \`${source}\` on base \`${base}\`. For recovery use this source and run ${runId} with the bump off.\n`,
        );
        return;
      }
      assert.equal(field(pull, "state"), "open", "Version PR closed without merge.");
    }
    await sleep(Math.min(30000, deadline - Date.now()));
  }
  throw new Error("Timed out waiting for the version PR. No release started.");
}

if (import.meta.main) {
  if (process.argv[2] === "create") {
    await prepare(process.env);
  } else {
    assert.equal(process.argv[2], "wait");
    await waitForMerge(process.env);
  }
}
