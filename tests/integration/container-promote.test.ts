import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  hubRepositoryPath,
  validateHubRepository,
  validatePublicationRun,
  validateReceipt,
} from "../../scripts/ci/container-promote.ts";
import { repository, publishWorkflow } from "../../scripts/ci/container-release.ts";
import { preparePatchCheckout } from "../helpers/release-patch.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const sourceSha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const env = {
  SOURCE_SHA: sourceSha,
  PUBLICATION_RUN_ID: "123",
  PUBLICATION_ATTEMPT: "2",
  NODE_BASE_IMAGE: `docker.io/library/node:24-bookworm@${digest}`,
};

test("Docker Hub promotion rejects receipts from another source, CI run or publication attempt", () => {
  const receipt = ["controller", "runtime"].map((image) => ({
    image,
    sourceSha,
    workflowSha: sourceSha,
    runId: "123",
    attempt: "2",
    ciRunId: "456",
    ciAttempt: "1",
    nodeBaseImage: env.NODE_BASE_IMAGE,
    platforms: ["linux/amd64", "linux/arm64"],
    digest,
    archiveSha256: "c".repeat(64),
    destination: `ghcr.io/openclaw/enterprise-${image}`,
    tag: `sha-${sourceSha}`,
  }));
  validateReceipt(receipt, env);
  // Each rejection names the guard that must refuse it, so removing any one guard fails.
  const runtime = (patch: Record<string, unknown>) => [receipt[0], { ...receipt[1], ...patch }];
  const prepared = (key: string) => ({
    message: new RegExp(`^Prepared image ${key} does not match`),
  });
  for (const [changed, changedEnv, guard] of [
    [{}, env, { name: "AssertionError", actual: false, expected: true }],
    [[receipt[1], receipt[0]], env, { operator: "deepStrictEqual" }],
    [[{ ...receipt[0], ciRunId: "0" }, receipt[1]], env, { operator: "match", actual: "0" }],
    [[{ ...receipt[0], ciAttempt: "x" }, receipt[1]], env, { operator: "match", actual: "x" }],
    [
      receipt,
      { ...env, NODE_BASE_IMAGE: "docker.io/library/node:24" },
      { operator: "match", actual: "docker.io/library/node:24" },
    ],
    [runtime({ sourceSha: "d".repeat(40) }), env, prepared("sourceSha")],
    [runtime({ attempt: "3" }), env, prepared("attempt")],
    [runtime({ ciRunId: "789" }), env, prepared("ciRunId")],
    [runtime({ nodeBaseImage: "docker.io/library/node:24" }), env, prepared("nodeBaseImage")],
    [runtime({ tag: "latest" }), env, { actual: "latest", expected: `sha-${sourceSha}` }],
    [runtime({ destination: receipt[0].destination }), env, { operator: "notStrictEqual" }],
  ] as const) {
    assert.throws(() => validateReceipt(changed, changedEnv), guard);
  }
  const workflow = { id: 789, path: publishWorkflow, state: "active" };
  const run = {
    id: 123,
    run_attempt: 2,
    workflow_id: 789,
    path: publishWorkflow,
    repository: { full_name: repository },
    head_repository: { full_name: repository },
    head_branch: "main",
    head_sha: sourceSha,
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
  };
  validatePublicationRun(run, workflow, env);
  const other = ".github/workflows/other.yml";
  for (const [changedRun, changedWorkflow, changedEnv, guard] of [
    [run, workflow, { ...env, PUBLICATION_RUN_ID: "0" }, { operator: "match", actual: "0" }],
    [run, workflow, { ...env, PUBLICATION_ATTEMPT: "x" }, { operator: "match", actual: "x" }],
    [{ ...run, id: 124 }, workflow, env, { actual: "124", expected: "123" }],
    [{ ...run, run_attempt: 3 }, workflow, env, { actual: "3", expected: "2" }],
    [run, { ...workflow, path: other }, env, { actual: other, expected: publishWorkflow }],
    [run, { ...workflow, state: "disabled_manually" }, env, { actual: "disabled_manually" }],
    [{ ...run, workflow_id: 1 }, workflow, env, { actual: 1, expected: 789 }],
    [{ ...run, path: other }, workflow, env, { actual: other, expected: publishWorkflow }],
    [
      { ...run, repository: { full_name: "other/enterprise" } },
      workflow,
      env,
      { actual: "other/enterprise", expected: repository },
    ],
    [
      { ...run, head_repository: { full_name: "fork/enterprise" } },
      workflow,
      env,
      { actual: "fork/enterprise", expected: repository },
    ],
    [{ ...run, head_branch: "feature" }, workflow, env, { actual: "feature", expected: "main" }],
    [{ ...run, head_sha: "d".repeat(40) }, workflow, env, { actual: "d".repeat(40) }],
    [{ ...run, event: "pull_request" }, workflow, env, { actual: "pull_request" }],
    [{ ...run, status: "in_progress" }, workflow, env, { actual: "in_progress" }],
    [{ ...run, conclusion: "failure" }, workflow, env, { actual: "failure", expected: "success" }],
  ] as const) {
    assert.throws(() => validatePublicationRun(changedRun, changedWorkflow, changedEnv), guard);
  }
});

test("Docker Hub promotion requires an exact pre-existing private repository", () => {
  const image = "docker.io/example/enterprise-controller";
  const repo = { namespace: "example", name: "enterprise-controller", is_private: true };
  assert.equal(
    hubRepositoryPath(image),
    "/v2/namespaces/example/repositories/enterprise-controller",
  );
  validateHubRepository(repo, image);
  const notPrivate = { message: /^Docker Hub repository must already exist and be private\./ };
  for (const [patch, guard] of [
    [{ is_private: false }, notPrivate],
    [{ is_private: undefined }, notPrivate],
    [{ namespace: "other" }, { actual: "other", expected: "example" }],
    [{ name: "other" }, { actual: "other", expected: "enterprise-controller" }],
  ] as const) {
    assert.throws(() => validateHubRepository({ ...repo, ...patch }, image), guard);
  }
  for (const invalid of [
    "",
    "example/image",
    "docker.io/library",
    `${image}:latest`,
    `ghcr.io/example/image`,
  ]) {
    assert.throws(() => hubRepositoryPath(invalid), {
      message: /^Set an explicit Docker Hub namespace\/repository without a tag or digest\./,
    });
  }
});

async function promotionCommand(directory: string, cwd?: string) {
  const preload = join(directory, "github.mjs");
  const promoteWorkflow = ".github/workflows/container-promote.yml";
  // Supply GitHub metadata only. The real command must match the attempt and own
  // all CLI streams and Actions output, including when the artifact is refused.
  await writeFile(
    preload,
    `
const env = process.env;
const repository = ${JSON.stringify(repository)};
const workflow = env.FIXTURE_WORKFLOW ?? ${JSON.stringify(publishWorkflow)};
const headSha = env.FIXTURE_PUBLICATION_SHA ?? env.SOURCE_SHA;
const repo = { full_name: repository, default_branch: "main", private: false };
const run = {
  id: 123, run_attempt: Number(env.PUBLICATION_ATTEMPT), workflow_id: 89, path: workflow, repository: repo,
  head_repository: repo, head_branch: "main", head_sha: headSha,
  event: "workflow_dispatch", status: "completed", conclusion: "success",
};
const artifact = {
  id: 789, name: "container-publication-123-" + env.FIXTURE_ARTIFACT_ATTEMPT,
  expired: false, workflow_run: { id: 123, head_sha: headSha },
};
const qualified = (sha) => [
  "Approve release", "Verify approval", "Full Integration / Full Integration Aggregate", "Record qualified release"
].map(name => ({name, head_sha: sha, status: "completed",
  conclusion: name === "Full Integration / Full Integration Aggregate" ? env.FIXTURE_SUITE_RESULT ?? "success" : "success"}));
const prefix = "/repos/" + repository;
const responses = new Map([
  [prefix, repo],
  [prefix + "/compare/" + env.SOURCE_SHA + "...main", { status: "identical" }],
  [prefix + "/compare/" + env.SOURCE_SHA + "..." + env.GITHUB_WORKFLOW_SHA, { status: "identical" }],
  [prefix + "/environments/container-publish", {
    name: "container-publish", can_admins_bypass: false,
    deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
  }],
  [prefix + "/environments/container-publish/deployment-branch-policies", {
    branch_policies: [{ name: "main", type: "branch" }],
  }],
  [prefix + "/actions/runs/123", run],
  [prefix + "/actions/workflows/" + workflow.split("/").at(-1), { id: 89, path: workflow, state: "active" }],
  [prefix + "/actions/runs/123/attempts/1/jobs", { jobs: [...qualified(headSha), {
    name: "Publish / Aliases / aliases", head_sha: headSha, status: "completed",
    conclusion: env.FIXTURE_ALIAS_RESULT,
  }] }],
  [prefix + "/actions/runs/123/artifacts", { artifacts: [artifact] }],
]);
if (headSha !== env.SOURCE_SHA) {
  responses.set(prefix + "/compare/" + env.SOURCE_SHA + "..." + headSha, {status: "ahead"});
}
if (env.FIXTURE_ORIGINAL_SHA) {
  const original = env.FIXTURE_ORIGINAL_SHA;
  responses.set(prefix + "/actions/runs/456", { ...run, id: 456, head_sha: original, conclusion: "failure" });
  responses.set(prefix + "/actions/runs/456/attempts/1/jobs", { jobs: qualified(original) });
  responses.set(prefix + "/compare/" + env.SOURCE_SHA + "..." + original, {status: "ahead"});
}
if (env.FIXTURE_PATCH) {
  const { base, name, baseHistory, approval } = JSON.parse(env.FIXTURE_PATCH);
  responses.set(prefix + "/compare/" + env.SOURCE_SHA + "...main", {status: "diverged"});
  responses.set(prefix + "/compare/" + env.SOURCE_SHA + "..." + env.GITHUB_WORKFLOW_SHA, {status: "diverged"});
  responses.set(prefix + "/compare/" + base + "..." + env.GITHUB_WORKFLOW_SHA, {status: baseHistory});
  for (const id of env.FIXTURE_ORIGINAL_SHA ? [123, 456] : [123]) {
    const { jobs } = responses.get(prefix + "/actions/runs/" + id + "/attempts/1/jobs");
    const sha = jobs[0].head_sha;
    const job = {head_sha: sha, status: "completed"};
    jobs.push({ ...job, name: "Create version branch", conclusion: sha === base ? "success" : "skipped" });
    jobs.push({ ...job, name, conclusion: "success" });
    if (id === (env.FIXTURE_ORIGINAL_SHA ? 456 : 123)) {
      jobs.find(job => job.name === "Verify approval").conclusion = approval;
    }
  }
}
globalThis.fetch = async (url) => {
  const { origin, pathname } = new URL(url);
  return origin === "https://api.github.com" && responses.has(pathname)
    ? Response.json(responses.get(pathname))
    : new Response(null, { status: 404 });
};
`,
  );
  const command = new URL("../../scripts/ci/container-promote.ts", import.meta.url);
  return (
    artifactAttempt: string,
    outputPath: string,
    fixture: NodeJS.ProcessEnv = {},
    args = ["validate"],
  ) =>
    spawnSync(process.execPath, ["--import", preload, fileURLToPath(command), ...args], {
      encoding: "utf8",
      cwd,
      env: {
        ...env,
        GITHUB_REPOSITORY: repository,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        GITHUB_REF: "refs/heads/main",
        GITHUB_WORKFLOW_REF: `${repository}/${promoteWorkflow}@refs/heads/main`,
        GITHUB_WORKFLOW_SHA: sourceSha,
        GITHUB_SHA: sourceSha,
        GITHUB_OUTPUT: outputPath,
        GH_TOKEN: "synthetic-workflow-token",
        FIXTURE_ARTIFACT_ATTEMPT: artifactAttempt,
        ...fixture,
      },
    });
}

function releaseImages(runId: string, workflowSha: string, source = sourceSha) {
  return ["controller", "runtime"].map((image) => ({
    image,
    sourceSha: source,
    workflowSha,
    runId,
    attempt: "1",
    digest,
    nodeBaseImage: env.NODE_BASE_IMAGE,
    platforms: ["linux/amd64", "linux/arm64"],
    archiveSha256: "c".repeat(64),
    destination: `ghcr.io/openclaw/enterprise-${image}`,
    tag: `sha-${source}`,
    aliasTag: "latest",
  }));
}

test("promotion validation writes only the artifact ID for the selected publication attempt", async (t) => {
  const directory = await temporaryDirectory(t, "container-promotion-");
  const validate = await promotionCommand(directory);
  const output = join(directory, "output");
  const admitted = validate("2", output);
  assert.deepEqual([admitted.status, admitted.stdout, admitted.stderr], [0, "", ""]);
  assert.equal(await readFile(output, "utf8"), "artifact_id=789\n");

  const directOutput = join(directory, "image-publisher-output");
  const direct = validate("2", directOutput, {
    FIXTURE_WORKFLOW: ".github/workflows/publish-oce-images.yml",
    FIXTURE_PUBLICATION_SHA: "d".repeat(40),
  });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(await readFile(directOutput, "utf8"), "artifact_id=789\n");
  const refusedOutput = join(directory, "refused-output");
  const refused = validate("1", refusedOutput);
  assert.deepEqual(
    [refused.status, refused.stdout, refused.stderr],
    [1, "", "The exact successful publication receipt is required.\n\n0 !== 1\n\n"],
  );
  await assert.rejects(readFile(refusedOutput), { code: "ENOENT" });

  // A recovery uses the final publisher's newer workflow commit for artifact
  // and job lookup. A green rehearsal with a skipped alias job cannot promote.
  const recovered = {
    FIXTURE_WORKFLOW: ".github/workflows/release-oce.yml",
    FIXTURE_PUBLICATION_SHA: "d".repeat(40),
    FIXTURE_ALIAS_RESULT: "success",
    PUBLICATION_ATTEMPT: "1",
  };
  const recoveredOutput = join(directory, "recovered-output");
  assert.equal(validate("1", recoveredOutput, recovered).status, 0);
  assert.equal(await readFile(recoveredOutput, "utf8"), "artifact_id=789\n");
  const skipped = validate("1", refusedOutput, { ...recovered, FIXTURE_ALIAS_RESULT: "skipped" });
  assert.equal(skipped.status, 1);
  assert.match(skipped.stderr, /skipped/);
  await assert.rejects(readFile(refusedOutput), { code: "ENOENT" });

  // Reach the Docker Hub destination check through both publication paths.
  // The test supplies no destination credentials or registry writes.
  const receiptPath = join(directory, "publication.json");
  const originalSha = "e".repeat(40);
  const qualify = async (runId: string, workflowSha: string, suiteResult = "success") => {
    await writeFile(receiptPath, JSON.stringify(releaseImages(runId, workflowSha)));
    return validate(
      "1",
      recoveredOutput,
      {
        ...recovered,
        FIXTURE_ORIGINAL_SHA: originalSha,
        FIXTURE_SUITE_RESULT: suiteResult,
        ARTIFACT_ID: "789",
      },
      ["promote", receiptPath],
    );
  };
  const destinations = /Use separate Docker Hub repositories/;
  assert.match((await qualify("123", recovered.FIXTURE_PUBLICATION_SHA)).stderr, destinations);
  const missingSuite = await qualify("123", recovered.FIXTURE_PUBLICATION_SHA, "skipped");
  assert.match(missingSuite.stderr, /skipped/);
  assert.match((await qualify("456", originalSha)).stderr, destinations);
  assert.match(
    (await qualify("456", recovered.FIXTURE_PUBLICATION_SHA)).stderr,
    /Prepared image workflowSha/,
  );
});

test("full release promotion checks the pinned patch after release branch deletion", async (t) => {
  const {
    root,
    origin,
    ref,
    base,
    source,
    git,
    env: release,
  } = await preparePatchCheckout(t, false);
  // Keep the published tag on the remote. Fetch only main into a fresh checkout
  // so the command must retrieve the released commit without the original branch.
  const tag = "refs/tags/v0.1.10";
  git(origin, "update-ref", tag, source);
  git(origin, "update-ref", "-d", ref);
  const checkout = join(root, "promotion");
  git(root, "clone", "--quiet", "--no-local", "--no-tags", "--branch", "main", origin, checkout);
  const head = git(checkout, "rev-parse", "HEAD");
  const validate = await promotionCommand(root, checkout);
  const receiptPath = join(root, "publication.json");
  const output = join(root, "promotion-output");
  await writeFile(
    release.GITHUB_EVENT_PATH,
    JSON.stringify({ inputs: { source_sha: source, publication_run_id: "123" } }),
  );
  const promote = async ({
    receiptSource = source,
    baseHistory = "ahead",
    producer = "123",
    receiptRun = "",
    mode = "full",
    alias = "latest",
    approval = "success",
  } = {}) => {
    await writeFile(
      receiptPath,
      JSON.stringify(releaseImages(receiptRun || producer, base, receiptSource)),
    );
    return validate(
      "1",
      output,
      {
        ...release,
        GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/container-promote.yml@refs/heads/main`,
        GITHUB_RUN_ID: "789",
        GITHUB_SHA: head,
        GITHUB_WORKFLOW_SHA: head,
        SOURCE_SHA: source,
        PUBLICATION_ATTEMPT: "1",
        ARTIFACT_ID: "789",
        FIXTURE_WORKFLOW: ".github/workflows/release-oce.yml",
        FIXTURE_PUBLICATION_SHA: producer === "123" ? base : head,
        FIXTURE_ORIGINAL_SHA: producer === "123" ? undefined : base,
        FIXTURE_ALIAS_RESULT: "success",
        FIXTURE_PATCH: JSON.stringify({
          name: `Patch ${base} ${source} ${mode} ${alias} ${producer}`,
          base,
          baseHistory,
          approval,
        }),
      },
      ["promote", receiptPath],
    );
  };
  const destinations = /Use separate Docker Hub repositories/;
  assert.match((await promote()).stderr, destinations);
  assert.match((await promote({ producer: "456" })).stderr, destinations);
  assert.match((await promote({ producer: "456", approval: "skipped" })).stderr, /Verify approval/);
  assert.match((await promote({ receiptRun: "456" })).stderr, /approved patch run/);
  assert.match((await promote({ mode: "images" })).stderr, /Image-only releases/);
  assert.match((await promote({ alias: "stable" })).stderr, /release alias changed/);
  assert.match((await promote({ receiptSource: head })).stderr, /Prepared image sourceSha/);
  assert.match(
    (await promote({ baseHistory: "diverged" })).stderr,
    /Publication base must precede/,
  );
  // A cached copy of the original patch must not hide a moved release tag.
  git(origin, "update-ref", tag, head);
  assert.match((await promote()).stderr, /release branch or tag changed/);
});
