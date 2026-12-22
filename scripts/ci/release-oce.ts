import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  github,
  githubPages,
  publicationAlias,
  releaseWorkflow,
  repository,
  validateContext,
  verifyEnvironment,
  verifyMainSource,
} from "./container-release/admission.ts";
import {
  digestPattern,
  field,
  integerPattern,
  match,
  shaPattern,
} from "./container-release/metadata.ts";

import { previewPatch, verifyPatchSource } from "./release-patch.ts";

const api = `repos/${repository}/actions/runs`;
const hexDigest = /^[a-f0-9]{64}$/u;

function checkRun(run: unknown, jobs: unknown[], env: NodeJS.ProcessEnv, retryChecks: boolean) {
  match(env.RECOVERY_RUN_ID, integerPattern);
  assert.equal(String(field(run, "id")), env.RECOVERY_RUN_ID);
  assert.equal(field(run, "path"), releaseWorkflow);
  assert.equal(field(run, "event"), "workflow_dispatch");
  assert.equal(field(run, "head_branch"), "main");
  const workflowSha = field(run, "head_sha");
  match(workflowSha, shaPattern);
  for (const key of ["repository", "head_repository"]) {
    assert.equal(field(field(run, key), "full_name"), repository);
  }
  assert.equal(field(run, "run_attempt"), 1, "The original attempt must still be attempt 1.");
  assert.equal(field(run, "status"), "completed");
  const interrupted =
    env.IMAGES_ONLY === "true" ? ["failure", "cancelled", "timed_out"] : ["failure", "cancelled"];
  assert.ok(
    interrupted.includes(String(field(run, "conclusion"))),
    `Expected the original publish run to conclude with one of: ${interrupted.join(", ")}.`,
  );
  const required = new Map<string, string[]>([
    ["Approve release", ["success"]],
    ["Verify approval", ["success"]],
  ]);
  if (!retryChecks && env.IMAGES_ONLY === "true") {
    required.set("Publish images only (Full Integration skipped)", interrupted);
  } else if (!retryChecks) {
    required.set("Full Integration / Full Integration Aggregate", ["success"]);
    required.set("Record qualified release", ["success"]);
  }
  for (const [name, conclusions] of required) {
    const matches = jobs.filter((job) => {
      const jobName = field(job, "name");
      // Image-only runs before the shared publisher ran this step in the caller.
      return (
        jobName === name ||
        (name === "Publish images only (Full Integration skipped)" &&
          jobName === `${name} / Publish images`)
      );
    });
    assert.equal(matches.length, 1, `Missing or ambiguous original job: ${name}.`);
    assert.equal(field(matches[0], "head_sha"), workflowSha);
    assert.equal(field(matches[0], "status"), "completed");
    assert.ok(
      conclusions.includes(String(field(matches[0], "conclusion"))),
      `Unexpected original job outcome: ${name}.`,
    );
  }
  return workflowSha;
}

export function validateProducer(run: unknown, jobs: unknown[], env: NodeJS.ProcessEnv) {
  return checkRun(run, jobs, env, false);
}

async function verifySourceAtDispatch(source: string | undefined, workflowSha: string | undefined) {
  match(source, shaPattern);
  match(workflowSha, shaPattern);
  if (source === workflowSha) {
    return;
  }
  const comparison = await github(`repos/${repository}/compare/${source}...${workflowSha}`);
  assert.equal(field(comparison, "status"), "ahead", "Source must be in main history at dispatch.");
}

async function producerRun(env: NodeJS.ProcessEnv) {
  match(env.RECOVERY_RUN_ID, integerPattern);
  const path = `${api}/${env.RECOVERY_RUN_ID}`;
  const [run, jobs, definition] = await Promise.all([
    github(path),
    githubPages(`${path}/attempts/1/jobs`, "jobs"),
    github(`repos/${repository}/actions/workflows/release-oce.yml`),
  ]);
  assert.equal(field(definition, "path"), releaseWorkflow);
  assert.equal(field(definition, "state"), "active");
  assert.equal(field(run, "workflow_id"), field(definition, "id"));
  return { run, jobs };
}

// Read only the source selection job of the authenticated first attempt. GitHub
// retains its name even when the CLI destination check fails before qualification.
export function patchSelection(
  jobs: unknown[],
  workflowSha: string,
  source: string | undefined,
  requireSuccess = true,
) {
  const selections = jobs.filter((job) => String(field(job, "name")).startsWith("Patch "));
  const branches = jobs.filter((job) => field(job, "name") === "Create version branch");
  if (!selections.length) {
    assert.ok(
      !branches.some((job) => field(job, "conclusion") === "success"),
      "Missing patch selection.",
    );
    return;
  }
  assert.equal(selections.length, 1);
  assert.equal(branches.length, 1);
  const [selection] = selections;
  const [branch] = branches;
  for (const job of [selection, branch]) {
    assert.equal(field(job, "head_sha"), workflowSha);
    assert.equal(field(job, "status"), "completed");
  }
  const allowed = requireSuccess ? ["success"] : ["success", "failure", "cancelled", "timed_out"];
  assert.ok(
    allowed.includes(String(field(selection, "conclusion"))),
    "Unexpected patch selection outcome.",
  );
  const parts = String(field(selection, "name")).split(" ");
  assert.equal(parts.length, 6);
  const [, base, pinned, mode, alias, producer] = parts;
  match(base, shaPattern);
  match(pinned, shaPattern);
  assert.equal(pinned, source, "The original release selected another commit.");
  assert.ok(mode === "images" || mode === "full");
  assert.equal(publicationAlias(alias), alias);
  match(producer, integerPattern);
  if (field(branch, "conclusion") === "success") {
    assert.equal(base, workflowSha, "The approved base must be the original main SHA.");
  } else {
    assert.equal(field(branch, "conclusion"), "skipped");
    execFileSync("git", ["merge-base", "--is-ancestor", base, workflowSha]);
  }
  return { base, source: pinned, imagesOnly: mode === "images", alias, producer };
}

function originalPatch(
  jobs: unknown[],
  workflowSha: string,
  env: NodeJS.ProcessEnv,
  retry = false,
) {
  const patch = patchSelection(jobs, workflowSha, env.SOURCE_SHA, !retry);
  if (patch) {
    assert.equal(patch.producer, env.RECOVERY_RUN_ID, "Select the original artifact producer.");
    assert.equal(patch.imagesOnly, env.IMAGES_ONLY === "true", "Original release mode changed.");
    assert.equal(patch.alias, publicationAlias(env.IMAGE_TAG), "Original release alias changed.");
  }
  return patch;
}

export async function verifyProducer(env: NodeJS.ProcessEnv) {
  const { run, jobs } = await producerRun(env);
  const workflowSha = validateProducer(run, jobs, env);
  const patch = originalPatch(jobs, workflowSha, env);
  assert.equal(patch?.base, env.RELEASE_PATCH_BASE || undefined, "Release base changed.");
  if (!patch) {
    await verifySourceAtDispatch(env.SOURCE_SHA, workflowSha);
  }
  return workflowSha;
}

// Rebuild only if all jobs of the selected publisher were skipped. Once a
// publisher started, recovery must use the original qualified artifacts.
async function admitRecovery(env: NodeJS.ProcessEnv) {
  const { run, jobs } = await producerRun(env);
  const publisher =
    env.IMAGES_ONLY === "true" ? "Publish images only (Full Integration skipped)" : "Publish";
  const publicationJobs = jobs.filter((job) => {
    const name = field(job, "name");
    return typeof name === "string" && (name === publisher || name.startsWith(publisher + " /"));
  });
  const retry =
    jobs.some((job) => String(field(job, "name")).startsWith("Patch ")) &&
    publicationJobs.length > 0 &&
    publicationJobs.every(
      (job) => field(job, "status") === "completed" && field(job, "conclusion") === "skipped",
    );
  const workflowSha = checkRun(run, jobs, env, retry);
  const patch = originalPatch(jobs, workflowSha, env, retry);
  if (!patch) {
    await verifySourceAtDispatch(env.SOURCE_SHA, workflowSha);
    return false;
  }
  verifyPatchSource({ ...env, RELEASE_PATCH_BASE: patch.base });
  await appendFile(env.GITHUB_OUTPUT!, `patch_base=${patch.base}\nretry=${retry}\n`);
  await appendFile(
    env.GITHUB_STEP_SUMMARY!,
    retry
      ? "Repeat release checks on the pinned version commit with no new bump.\n"
      : "Recover the original qualified version branch artifacts.\n",
  );
  return true;
}

async function admit(env: NodeJS.ProcessEnv) {
  publicationAlias(env.IMAGE_TAG);
  if (env.IMAGES_ONLY === "true") {
    assert.equal(env.PUBLISH, "true", "Image-only publication requires publish.");
  }
  if (env.BUMP_PATCH === "true") {
    previewPatch(env);
  }
  if (env.RECOVERY_RUN_ID) {
    assert.equal(env.PUBLISH, "true", "Recovery requires explicit publication.");
    if (await admitRecovery(env)) {
      validateContext(env, await github(`repos/${repository}`), releaseWorkflow);
      await verifyEnvironment();
      return;
    }
  }
  await verifyMainSource(env, releaseWorkflow);
  await verifySourceAtDispatch(env.SOURCE_SHA, env.GITHUB_WORKFLOW_SHA);
  if (env.PUBLISH === "true") {
    await verifyEnvironment();
  }
}

export function validateQualification(env: NodeJS.ProcessEnv) {
  assert.notEqual(env.IMAGES_ONLY, "true", "Image-only publication cannot qualify a full release.");
  match(env.SOURCE_SHA, shaPattern);
  match(env.GITHUB_RUN_ID, integerPattern);
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  match(env.GITHUB_WORKFLOW_SHA, shaPattern);
  assert.equal(
    env.FULL_SUITE,
    `all:${env.SOURCE_SHA}:${env.GITHUB_RUN_ID}:1`,
    "Missing successful Full Integration lane all for this release.",
  );
  match(env.VERSION, /^\d+\.\d+\.\d+$/u);
  assert.equal(env.IMAGE_VERSION, env.VERSION);
  assert.equal(env.CLI_VERSION, `v${env.VERSION}`);
  match(env.IMAGE_CONTROLLER, digestPattern);
  match(env.IMAGE_RUNTIME, digestPattern);
  match(env.CHART_SHA256, hexDigest);
  match(env.CLI_SHA256SUMS_DIGEST, hexDigest);
  assert.ok(env.PUBLISH === "true" || env.PUBLISH === "false");
  return {
    source: env.SOURCE_SHA,
    version: env.VERSION,
    producer: env.GITHUB_RUN_ID,
    attempt: "1",
    workflowSha: env.GITHUB_WORKFLOW_SHA,
    alias: publicationAlias(env.IMAGE_TAG),
    publish: env.PUBLISH === "true",
    suite: env.FULL_SUITE,
    approver: env.GITHUB_ACTOR,
    controller: env.IMAGE_CONTROLLER,
    runtime: env.IMAGE_RUNTIME,
    chart: env.CHART_SHA256,
    cli: env.CLI_SHA256SUMS_DIGEST,
  };
}

async function inventory(producer: string) {
  const artifacts = await githubPages(`${api}/${producer}/artifacts`, "artifacts");
  return ["container-controller", "container-runtime", "release-chart", "occ-cli"].map((prefix) => {
    const name = `${prefix}-${producer}-1`;
    const matches = artifacts.filter((artifact) => field(artifact, "name") === name);
    assert.equal(matches.length, 1, `Expected one original artifact named ${name}.`);
    const artifact = matches[0];
    assert.equal(field(artifact, "expired"), false, `Original artifact expired: ${name}.`);
    const digest = field(artifact, "digest");
    match(digest, digestPattern);
    const id = field(artifact, "id");
    match(String(id), integerPattern);
    return { name, id, digest };
  });
}

async function record(directory: string, env: NodeJS.ProcessEnv) {
  const evidence = validateQualification(env);
  const artifacts = await inventory(evidence.producer);
  await writeFile(
    join(directory, "release.json"),
    JSON.stringify({ ...evidence, artifacts }, null, 2),
  );
  await appendFile(
    env.GITHUB_STEP_SUMMARY!,
    `Qualified ${evidence.version} from \`${evidence.source}\` in run ${evidence.producer}, attempt 1. Workflow commit \`${evidence.workflowSha}\`.\n\n| Output | Digest |\n| --- | --- |\n| Controller | \`${evidence.controller}\` |\n| Runtime | \`${evidence.runtime}\` |\n| Helm archive | \`${evidence.chart}\` |\n| CLI SHA256SUMS | \`${evidence.cli}\` |\n\nSelected image alias: \`${evidence.alias}\`.\n`,
  );
}

async function verifyManifest(directory: string, env: NodeJS.ProcessEnv) {
  const producer = env.RECOVERY_RUN_ID || env.GITHUB_RUN_ID;
  match(producer, integerPattern);
  if (env.RELEASE_PATCH_BASE) {
    validateContext(env, await github(`repos/${repository}`), releaseWorkflow);
    verifyPatchSource(env);
  } else {
    await verifyMainSource(env, releaseWorkflow);
    await verifySourceAtDispatch(env.SOURCE_SHA, env.GITHUB_WORKFLOW_SHA);
  }
  const workflowSha = env.RECOVERY_RUN_ID ? await verifyProducer(env) : env.GITHUB_WORKFLOW_SHA;
  const receipt: unknown = JSON.parse(await readFile(join(directory, "release.json"), "utf8"));
  assert.equal(field(receipt, "producer"), producer);
  assert.equal(field(receipt, "attempt"), "1");
  assert.equal(field(receipt, "publish"), true, "A rehearsal cannot authorize recovery.");
  assert.equal(field(receipt, "source"), env.SOURCE_SHA);
  assert.equal(field(receipt, "suite"), `all:${env.SOURCE_SHA}:${producer}:1`);
  assert.equal(field(receipt, "workflowSha"), workflowSha);
  assert.equal(field(receipt, "version"), env.VERSION);
  assert.equal(field(receipt, "alias"), publicationAlias(env.IMAGE_TAG));
  assert.deepEqual(
    field(receipt, "artifacts"),
    await inventory(producer),
    "Original artifact inventory changed.",
  );
  const checksum = field(receipt, "cli");
  match(checksum, hexDigest);
  await appendFile(env.GITHUB_OUTPUT!, `cli_digest=${checksum}\n`);
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  const [, , operation, directory] = process.argv;
  switch (operation) {
    case "admit":
      await admit(process.env);
      break;
    case "record":
      await record(directory!, process.env);
      break;
    case "verify":
      await verifyManifest(directory!, process.env);
      break;
    default:
      throw new Error("Expected admit, record or verify.");
  }
}
