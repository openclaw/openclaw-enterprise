import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";

import { publicationAlias, verifyMainSource } from "./container-release/admission.ts";
import {
  field,
  integerPattern,
  match,
  releaseWorkflow,
  repository,
  shaPattern,
} from "./container-release/metadata.ts";
import { renderChangelog } from "./release-changelog.ts";
import {
  readChangelogIndex,
  createCloseout,
  createPatch,
  planPatch,
  verifyPatchBase,
} from "./release-patch-git.ts";
import { previousRelease } from "./release-previous.ts";
import { verifyReleaseSource } from "./release-source.ts";

const api = `repos/${repository}`;

export function verifyPatchSource(env: NodeJS.ProcessEnv) {
  const selected = verifyReleaseSource(env);
  assert.ok(selected, "Missing approved patch base.");
  const { base, patch, promotion } = selected;
  verifyPatchBase(base, promotion ? undefined : patch.version);
  return selected;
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
    `Approve ${version} → ${next} on \`${base}\`. ${mode} Alias \`${publicationAlias(env.IMAGE_TAG)}\`. This run publishes from the release branch before opening the version PR.\n`,
  );
}

async function prepare(env: NodeJS.ProcessEnv) {
  const { base, runId } = branchInputs(env);
  await verifyMainSource(env, releaseWorkflow);
  const { source, branch, next } = createPatch(base, runId);
  appendFileSync(env.GITHUB_OUTPUT!, `source=${source}\n`);
  appendFileSync(
    env.GITHUB_STEP_SUMMARY!,
    `Release ${next} from \`${branch}\` at \`${source}\`. Keep the branch unchanged until the version PR merges. For recovery use this SHA and run ${runId} with the bump off.\n`,
  );
}

async function closeout(env: NodeJS.ProcessEnv) {
  const { base, source, patch, promotion, imagesOnly } = verifyPatchSource(env);
  assert.ok(!promotion);
  match(env.GITHUB_RUN_ID, integerPattern);
  const repoUrl = `https://github.com/${repository}`;
  const run = `${repoUrl}/actions/runs/${env.GITHUB_RUN_ID}`;
  const mode = imagesOnly ? "both native-tested images" : "the images, Helm chart and CLI";
  const summary = env.GITHUB_STEP_SUMMARY!;
  appendFileSync(
    summary,
    `Published ${patch.next} at \`${source}\`. Do not republish. If changelog generation fails, prepare the version PR manually from this SHA.\n`,
  );
  const previous = await previousRelease(env);
  const notes = await renderChangelog({
    version: patch.next,
    source,
    previous,
    imagesOnly,
    index: readChangelogIndex(source),
    provider: { apiKey: env.CHANGELOG_OPENAI_API_KEY ?? "", model: env.OCE_CHANGELOG_MODEL ?? "" },
  });
  appendFileSync(summary, notes.status + "\n");
  verifyPatchSource(env);
  const { branch, head } = createCloseout(source, patch.next, notes);
  appendFileSync(
    summary,
    `If the PR is missing, [open it manually](${repoUrl}/compare/main...${branch}?expand=1).\n`,
  );
  const request = {
    title: `chore(release): record OCE ${patch.next} on main`,
    head: branch,
    base: "main",
    draft: false,
    body: [
      "## What Problem This Solves",
      `[Release OCE](${run}) published ${mode} from \`${source}\`.`,
      "## User Impact",
      `This updates the package and chart versions on main to ${patch.next} and adds [release notes](${repoUrl}/blob/${head}/CHANGELOG/${patch.next}.md) and the [contribution record](${repoUrl}/blob/${head}/CHANGELOG/records/${patch.next}.md). Merging does not publish again.`,
      "## Why This Change Was Made",
      "The release branch kept later changes on main out of the published artifacts.",
      notes.status,
      "Check the contribution record against the published range.",
      "## Evidence",
      `[Release checks and receipts](${run}) cover the version change on base \`${base}\`.`,
    ].join("\n\n"),
  };
  assert.ok(env.PR_TOKEN, "Missing Barnacle token for the version PR.");
  const response = await fetch(`https://api.github.com/${api}/pulls`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.PR_TOKEN}`, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 201, "Could not open the published version PR.");
  const pull: unknown = await response.json();
  assert.equal(field(field(pull, "head"), "sha"), head);
  assert.equal(field(field(pull, "base"), "ref"), "main");
  assert.equal(field(pull, "draft"), false);
  const number = field(pull, "number");
  assert.ok(typeof number === "number" && Number.isSafeInteger(number) && number > 0);
  appendFileSync(
    summary,
    `Review [version PR #${number}](${repoUrl}/pull/${number}) and merge it after the required checks and reviews pass.\n`,
  );
}

if (import.meta.main) {
  if (process.argv[2] === "create") {
    await prepare(process.env);
  } else {
    assert.equal(process.argv[2], "closeout");
    await closeout(process.env);
  }
}
