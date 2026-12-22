import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

// A protected caller supplies the approved base. Only its exact patch tree
// can qualify outside the workflow commit's history.
export function verifyReleaseSource(env: NodeJS.ProcessEnv) {
  const event: unknown = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  const inputs = field(event, "inputs");
  const source = env.SOURCE_SHA;
  const workflow = env.GITHUB_WORKFLOW_SHA;
  const base = env.RELEASE_PATCH_BASE;
  match(source, shaPattern);
  match(workflow, shaPattern);
  assert.equal(git("rev-parse", "HEAD"), workflow);
  assert.equal(env.GITHUB_SHA, workflow);
  if (!base) {
    assert.notEqual(field(inputs, "bump_patch"), "true");
    assert.equal(field(inputs, "source_sha"), source);
    git("merge-base", "--is-ancestor", source, workflow);
    return;
  }

  match(base, shaPattern);
  assert.equal(env.GITHUB_REPOSITORY, repository);
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_REF, "refs/heads/main");
  assert.equal(env.GITHUB_REF_PROTECTED, "true");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  const promotion =
    env.GITHUB_WORKFLOW_REF ===
    `${repository}/.github/workflows/container-promote.yml@refs/heads/main`;
  if (promotion) {
    match(env.PUBLICATION_RUN_ID, integerPattern);
    assert.equal(field(inputs, "publication_run_id"), env.PUBLICATION_RUN_ID);
  } else {
    assert.equal(env.GITHUB_WORKFLOW_REF, `${repository}/${releaseWorkflow}@refs/heads/main`);
    assert.equal(field(inputs, "publish"), "true");
  }

  const recovery = field(inputs, "recovery_run_id");
  if (promotion || recovery) {
    if (!promotion) {
      match(recovery, integerPattern);
      assert.equal(field(inputs, "bump_patch"), "false");
    }
    assert.equal(field(inputs, "source_sha"), source);
    // A retry can start from a newer, shallow checkout of protected main.
    if (base !== workflow && git("rev-parse", "--is-shallow-repository") === "true") {
      git("fetch", "--no-tags", "--unshallow", "origin", workflow);
    }
    git("merge-base", "--is-ancestor", base, workflow);
  } else {
    assert.equal(field(inputs, "bump_patch"), "true");
    assert.equal(field(inputs, "source_sha"), base);
    assert.equal(base, workflow);
  }

  // A full release retains its tag after branch deletion. During publication
  // always check the live branch, even when the object is already cached.
  const patch = planPatch(base);
  const ref = promotion ? `refs/tags/v${patch.next}` : `refs/heads/${patch.branch}`;
  git("fetch", "--no-tags", "origin", ref);
  assert.equal(
    git("rev-parse", "FETCH_HEAD^{commit}"),
    source,
    "The release branch or tag changed.",
  );
  assert.equal(git("show", "-s", "--format=%P", source), base);
  assert.equal(git("rev-parse", `${source}^{tree}`), patch.tree);
  return { base, source, patch, promotion, imagesOnly: field(inputs, "images_only") === "true" };
}

if (import.meta.main) {
  assert.equal(process.argv[2], "check");
  verifyReleaseSource(process.env);
}
