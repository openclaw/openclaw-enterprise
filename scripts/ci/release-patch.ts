import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { githubPages, publicationAlias, verifyMainSource } from "./container-release/admission.ts";
import {
  field,
  integerPattern,
  match,
  releaseWorkflow,
  repository,
  shaPattern,
} from "./container-release/metadata.ts";
import { createPatch, planPatch, verifyPatchBase } from "./release-patch-git.ts";
import { parsePatchProof, verifyReleaseSource, type PatchProof } from "./release-source.ts";

const api = `repos/${repository}`;

export function verifyPatchSource(env: NodeJS.ProcessEnv) {
  const selected = verifyReleaseSource(env);
  assert.ok(selected, "Missing patch evidence.");
  const { proof, patch, promotion } = selected;
  verifyPatchBase(proof.base, promotion ? undefined : patch.version);
  return selected;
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
    `Approve ${version} → ${next} on \`${base}\`. ${mode} Alias \`${publicationAlias(env.IMAGE_TAG)}\`. This run publishes from the release branch before opening the version PR.\n`,
  );
}

async function prepare(env: NodeJS.ProcessEnv) {
  const { base, runId } = branchInputs(env);
  await verifyMainSource(env, releaseWorkflow);
  const { source, branch, next } = createPatch(base, runId);
  const proof: PatchProof = {
    base,
    source,
    version: next,
    runId,
    workflowSha: base,
    attempt: "1",
    imagesOnly: env.IMAGES_ONLY === "true",
    alias: publicationAlias(env.IMAGE_TAG),
    retry: false,
  };
  appendFileSync(env.GITHUB_OUTPUT!, `source=${source}\nproof=${JSON.stringify(proof)}\n`);
  appendFileSync(
    env.GITHUB_STEP_SUMMARY!,
    `Release ${next} from \`${branch}\` at \`${source}\`. Keep the branch unchanged until the version PR merges. For recovery use this SHA and run ${runId} with the bump off.\n`,
  );
}

async function closeout(env: NodeJS.ProcessEnv) {
  const { proof, patch, promotion } = verifyPatchSource(env);
  assert.ok(!promotion && env.GH_TOKEN);
  match(env.GITHUB_RUN_ID, integerPattern);
  const repoUrl = `https://github.com/${repository}`;
  const run = `${repoUrl}/actions/runs/${env.GITHUB_RUN_ID}`;
  const mode = proof.imagesOnly ? "both native-tested images" : "the images, Helm chart and CLI";
  const request = {
    title: `chore(release): record OCE ${proof.version} on main`,
    head: patch.branch,
    base: "main",
    draft: false,
    body: [
      "## What Problem This Solves",
      `[Release OCE](${run}) published ${mode} from \`${proof.source}\`.`,
      "## User Impact",
      `This updates the package and chart versions on main to ${proof.version}. Merging does not publish again.`,
      "## Why This Change Was Made",
      "The release branch kept later changes on main out of the published artifacts.",
      "## Evidence",
      `[Release checks and receipts](${run}) cover the version change on base \`${proof.base}\`.`,
    ].join("\n\n"),
  };
  // A failed or uncertain PR write must never prompt a second publication.
  const summary = env.GITHUB_STEP_SUMMARY!;
  appendFileSync(
    summary,
    `Published ${proof.version} at \`${proof.source}\`. If the PR is missing, [open it manually](${repoUrl}/compare/main...${patch.branch}?expand=1). Do not republish.\n`,
  );
  const response = await fetch(`https://api.github.com/${api}/pulls`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify(request),
  });
  assert.equal(response.status, 201, "Could not open the published version PR.");
  const pull: unknown = await response.json();
  assert.equal(field(field(pull, "head"), "sha"), proof.source);
  assert.equal(field(field(pull, "base"), "ref"), "main");
  assert.equal(field(pull, "draft"), false);
  const number = field(pull, "number");
  assert.ok(typeof number === "number" && Number.isSafeInteger(number) && number > 0);
  appendFileSync(
    summary,
    `Review [version PR #${number}](${repoUrl}/pull/${number}) and merge it under the usual rules.\n`,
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
