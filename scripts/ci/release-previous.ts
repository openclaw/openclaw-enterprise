import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import { githubPages } from "./container-release/admission.ts";
import {
  digestPattern,
  field,
  images,
  integerPattern,
  match,
  releaseWorkflow,
  repository,
  shaPattern,
} from "./container-release/metadata.ts";
import { decodePublication } from "./container-release/publication-archive.ts";
import { readPatchSelection } from "./release-selection.ts";

const actions = `repos/${repository}/actions`;
const full = "Publish / Aliases / aliases";
const imagesOnly = "Publish images only (Full Integration skipped)";

// A non-bump dispatch can target an older main commit. Recovery can publish
// another run's bytes. Only the final publisher's receipt identifies that source.
async function receiptSource(id: string, workflow: string) {
  const artifacts = await githubPages(`${actions}/runs/${id}/artifacts`, "artifacts");
  const matches = artifacts.filter(
    (item) => field(item, "name") === `container-publication-${id}-1`,
  );
  assert.equal(matches.length, 1, `Missing or ambiguous publication receipt for run ${id}.`);
  const [artifact] = matches;
  assert.equal(field(artifact, "expired"), false, `Publication receipt for run ${id} expired.`);
  const run = field(artifact, "workflow_run");
  assert.equal(String(field(run, "id")), id);
  assert.equal(field(run, "head_sha"), workflow);
  const artifactId = field(artifact, "id");
  assert.ok(typeof artifactId === "number" && Number.isSafeInteger(artifactId) && artifactId > 0);
  const archive = execFileSync("gh", ["api", `${actions}/artifacts/${artifactId}/zip`], {
    timeout: 30_000,
    maxBuffer: 128 * 1024,
  });
  const digest = field(artifact, "digest");
  match(digest, digestPattern);
  const receipt = decodePublication(archive, digest);
  assert.ok(Array.isArray(receipt));
  assert.deepEqual(
    receipt.map((image) => field(image, "image")),
    images,
  );
  const source = field(receipt[0], "sourceSha");
  match(source, shaPattern);
  for (const image of receipt) {
    assert.equal(field(image, "sourceSha"), source);
    assert.equal(field(image, "tag"), `sha-${source}`);
    match(field(image, "digest"), digestPattern);
  }
  return source;
}

function timestamp(item: unknown, key: string) {
  const value = Date.parse(String(field(item, key)));
  assert.ok(Number.isFinite(value), `Missing release ${key}.`);
  return value;
}

async function publication(id: string, workflow: string) {
  const jobs = await githubPages(`${actions}/runs/${id}/attempts/1/jobs`, "jobs");
  const writers = jobs.filter((job) => {
    const name = field(job, "name");
    return (
      (name === full || name === imagesOnly || name === `${imagesOnly} / Publish images`) &&
      field(job, "conclusion") === "success"
    );
  });
  if (writers.length === 0) {
    return;
  }
  assert.equal(writers.length, 1, "Ambiguous Release OCE publication.");
  const [writer] = writers;
  assert.equal(field(writer, "status"), "completed");
  assert.equal(field(writer, "head_sha"), workflow);
  return {
    id,
    workflow,
    jobs,
    published: timestamp(writer, "completed_at"),
    imagesOnly: field(writer, "name") !== full,
  };
}

export async function previousRelease(env: NodeJS.ProcessEnv): Promise<string> {
  match(env.GITHUB_RUN_ID, integerPattern);
  match(env.GITHUB_WORKFLOW_SHA, shaPattern);
  const current = await publication(env.GITHUB_RUN_ID, env.GITHUB_WORKFLOW_SHA);
  assert.ok(current, "Missing successful publisher for this release.");
  // The publication lock ends before closeout. A prior writer may still be
  // opening its PR, and a later writer may already have finished.
  const runs = await githubPages(
    `${actions}/workflows/release-oce.yml/runs?branch=main&event=workflow_dispatch`,
    "workflow_runs",
  );
  let latest: typeof current | undefined;
  runs.sort((a, b) => timestamp(b, "updated_at") - timestamp(a, "updated_at"));
  for (const run of runs) {
    const id = String(field(run, "id"));
    if (id === current.id || timestamp(run, "created_at") > current.published) {
      continue;
    }
    if (latest && timestamp(run, "updated_at") < latest.published) {
      break;
    }
    match(id, integerPattern);
    assert.equal(field(run, "path"), releaseWorkflow);
    assert.equal(field(run, "event"), "workflow_dispatch");
    assert.equal(field(run, "head_branch"), "main");
    assert.equal(field(field(run, "repository"), "full_name"), repository);
    assert.equal(field(field(run, "head_repository"), "full_name"), repository);
    const workflow = field(run, "head_sha");
    match(workflow, shaPattern);
    const candidate = await publication(id, workflow);
    if (!candidate || candidate.published > current.published) {
      continue;
    }
    assert.notEqual(candidate.published, current.published, "Ambiguous publication cutoff.");
    assert.notEqual(
      candidate.published,
      latest?.published,
      "Ambiguous previous release publication time.",
    );
    if (!latest || candidate.published > latest.published) {
      latest = candidate;
    }
  }
  assert.ok(latest, "No previous Release OCE publication found.");
  const patch = readPatchSelection(latest.jobs, latest.workflow);
  if (!patch) {
    return receiptSource(latest.id, latest.workflow);
  }
  assert.equal(patch.imagesOnly, latest.imagesOnly, "Previous release mode changed.");
  // The patch commit changes only the version. Its base stays reachable after
  // branch deletion and excludes unrelated commits that arrived before squash.
  return patch.base;
}
