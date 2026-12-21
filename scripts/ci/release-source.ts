import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  field,
  integerPattern,
  match,
  releaseWorkflow,
  repository,
  shaPattern,
} from "./container-release/metadata.ts";
import { planPatch } from "./release-patch-git.ts";

// Only the protected caller produces this input. GitHub dispatch inputs never carry proof.
export type PatchProof = {
  base: string;
  source: string;
  merge: string;
  version: string;
  pr: number;
  runId: string;
  workflowSha: string;
  attempt: "1";
  alias: string;
  imagesOnly: boolean;
  retry: boolean;
};

export function parsePatchProof(json: string): PatchProof {
  const proof: unknown = JSON.parse(json);
  for (const key of ["base", "source", "merge", "workflowSha"]) {
    match(field(proof, key), shaPattern);
  }
  match(field(proof, "runId"), integerPattern);
  assert.equal(field(proof, "attempt"), "1");
  const pr = field(proof, "pr");
  assert.ok(typeof pr === "number" && Number.isSafeInteger(pr) && pr > 0);
  match(field(proof, "version"), /^\d+\.\d+\.\d+$/u);
  match(field(proof, "alias"), /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u);
  assert.equal(typeof field(proof, "imagesOnly"), "boolean");
  assert.equal(typeof field(proof, "retry"), "boolean");
  return proof as PatchProof;
}

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// A squash removes the source from main history. A shallow test checkout needs
// only the PR head and its parent. Release admission checks the squash separately.
export function verifyReleaseSource(env: NodeJS.ProcessEnv) {
  const event: unknown = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  const inputs = field(event, "inputs");
  const source = env.SOURCE_SHA;
  match(source, shaPattern);
  const workflow = env.GITHUB_WORKFLOW_SHA;
  match(workflow, shaPattern);
  assert.equal(git("rev-parse", "HEAD"), workflow);
  assert.equal(env.GITHUB_SHA, workflow);
  if (!env.RELEASE_PATCH_PROOF) {
    assert.equal(field(inputs, "source_sha"), source);
    git("merge-base", "--is-ancestor", source, workflow);
    return;
  }
  const proof = parsePatchProof(env.RELEASE_PATCH_PROOF);
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.GITHUB_REF_PROTECTED, "true");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  assert.equal(source, proof.source);
  if (
    env.GITHUB_WORKFLOW_REF ===
    `${repository}/.github/workflows/container-promote.yml@refs/heads/main`
  ) {
    assert.equal(field(inputs, "publication_run_id"), env.PUBLICATION_RUN_ID);
    assert.equal(field(inputs, "source_sha"), source);
    assert.equal(proof.imagesOnly, false);
  } else {
    assert.equal(env.GITHUB_WORKFLOW_REF, `${repository}/${releaseWorkflow}@refs/heads/main`);
    assert.equal(field(inputs, "publish"), "true");
    assert.equal(field(inputs, "images_only") === "true", proof.imagesOnly);
    assert.equal(field(inputs, "image_tag") || "latest", proof.alias);
    const recovery = field(inputs, "recovery_run_id");
    if (recovery) {
      match(recovery, integerPattern);
      assert.notEqual(field(inputs, "bump_patch"), "true");
      assert.equal(field(inputs, "source_sha"), source);
      assert.equal(proof.runId, proof.retry ? env.GITHUB_RUN_ID : recovery);
      if (proof.retry) {
        assert.equal(proof.workflowSha, workflow);
      }
    } else {
      assert.equal(field(inputs, "bump_patch"), "true");
      assert.equal(field(inputs, "source_sha"), proof.base);
      assert.equal(proof.base, workflow);
      assert.equal(proof.workflowSha, workflow);
      assert.equal(proof.runId, env.GITHUB_RUN_ID);
      assert.equal(proof.retry, false);
    }
  }
  // A deleted branch is normal. Fetch the GitHub PR ref by number, never an
  // operator-supplied URL. Only an exact match may become the build context.
  if (spawnSync("git", ["cat-file", "-e", `${source}^{commit}`]).status !== 0) {
    git("fetch", "--no-tags", "origin", `refs/pull/${proof.pr}/head`);
    assert.equal(git("rev-parse", "FETCH_HEAD"), source);
  }
  const patch = planPatch(proof.base);
  assert.equal(proof.version, patch.next);
  assert.equal(git("show", "-s", "--format=%P", source), proof.base);
  assert.equal(git("rev-parse", `${source}^{tree}`), patch.tree);
  return { proof, patch };
}

if (import.meta.main) {
  assert.equal(process.argv[2], "check");
  verifyReleaseSource(process.env);
}
