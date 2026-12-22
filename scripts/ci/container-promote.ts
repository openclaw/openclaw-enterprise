import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  imagePublishWorkflow,
  readStandalonePublicationWorkflow,
  releaseWorkflow,
} from "./container-release/admission.ts";
import { verifyProducer as verifyReleasePreparation } from "./release-oce.ts";
import { patchSelection } from "./release-selection.ts";
import { verifyPatchSource } from "./release-patch.ts";
import {
  github,
  githubPages,
  inspectDigest,
  publishWorkflow,
  repository,
  skopeo,
  skopeoLogin,
  validateContext,
  validatePreparedImage,
  verifyCi,
  verifyEnvironment,
  verifyGhcr,
  verifyMainSource,
} from "./container-release.ts";

const promoteWorkflow = ".github/workflows/container-promote.yml";

type ReceiptImage = {
  image: string;
  destination: unknown;
  platformDigests?: unknown;
  digest: string;
  tag: string;
};

type StandaloneReceiptImage = ReceiptImage & { ciRunId: string; ciAttempt: string };

function property<K extends PropertyKey>(value: unknown, key: K): unknown {
  return (value as { [P in K]: unknown })[key];
}

function optionalProperty<K extends PropertyKey>(value: unknown, key: K): unknown {
  return (value as { [P in K]: unknown } | null | undefined)?.[key];
}

export function validatePublicationRun(
  run: unknown,
  workflow: unknown,
  env: NodeJS.ProcessEnv,
  expectedPath:
    typeof publishWorkflow | typeof imagePublishWorkflow | typeof releaseWorkflow = publishWorkflow,
  workflowSha = env.SOURCE_SHA,
) {
  assert.match(env.PUBLICATION_RUN_ID ?? "", /^[1-9][0-9]*$/);
  assert.match(env.PUBLICATION_ATTEMPT ?? "", /^[1-9][0-9]*$/);
  assert.equal(String(property(run, "id")), env.PUBLICATION_RUN_ID);
  assert.equal(String(property(run, "run_attempt")), env.PUBLICATION_ATTEMPT);
  assert.equal(property(workflow, "path"), expectedPath);
  assert.equal(property(workflow, "state"), "active");
  assert.equal(property(run, "workflow_id"), property(workflow, "id"));
  assert.equal(property(run, "path"), expectedPath);
  assert.equal(optionalProperty(property(run, "repository"), "full_name"), repository);
  assert.equal(optionalProperty(property(run, "head_repository"), "full_name"), repository);
  assert.equal(property(run, "head_branch"), "main");
  assert.equal(property(run, "head_sha"), workflowSha);
  assert.equal(property(run, "event"), "workflow_dispatch");
  assert.equal(property(run, "status"), "completed");
  assert.equal(property(run, "conclusion"), "success");
}

export function requireImagePublicationJob(
  jobs: unknown[],
  workflow: typeof publishWorkflow | typeof imagePublishWorkflow,
  workflowSha: string | undefined,
) {
  const name = "Publish exact OCI digests to public GHCR";
  const matches = jobs.filter((job) => {
    const actual = property(job, "name");
    // Enterprise Containers called the writer directly before it used the shared workflow.
    return actual === name || (workflow === publishWorkflow && actual === `${name} / ${name}`);
  });
  assert.equal(matches.length, 1, "Require the exact image publication job.");
  assert.equal(property(matches[0], "head_sha"), workflowSha);
  assert.equal(property(matches[0], "status"), "completed");
  assert.equal(
    property(matches[0], "conclusion"),
    "success",
    "The image publication job must succeed.",
  );
}

function validateImageReceipt(
  receipt: unknown,
  env: NodeJS.ProcessEnv,
  workflowSha: string | undefined,
  unified: boolean,
): asserts receipt is [ReceiptImage, ReceiptImage] {
  assert.ok(Array.isArray(receipt));
  const images: unknown[] = receipt;
  assert.deepEqual(
    images.map((image) => property(image, "image")),
    ["controller", "runtime"],
  );
  const ciRunId = property(images[0], "ciRunId");
  const ciAttempt = property(images[0], "ciAttempt");
  if (!unified) {
    assert.match((ciRunId ?? "") as string, /^[1-9][0-9]*$/);
    assert.match((ciAttempt ?? "") as string, /^[1-9][0-9]*$/);
  } else {
    assert.equal(ciRunId, undefined);
    assert.equal(ciAttempt, undefined);
  }
  assert.match(
    env.NODE_BASE_IMAGE ?? "",
    /^docker\.io\/library\/node:24[.-][a-z0-9.-]+@sha256:[a-f0-9]{64}$/,
  );
  for (const image of images) {
    validatePreparedImage(image, {
      sourceSha: env.SOURCE_SHA,
      workflowSha,
      runId: env.PUBLICATION_RUN_ID,
      attempt: env.PUBLICATION_ATTEMPT,
      ciRunId,
      ciAttempt,
      nodeBaseImage: env.NODE_BASE_IMAGE,
      image: property(image, "image"),
    });
    assert.equal(property(image, "tag"), `sha-${env.SOURCE_SHA}`);
  }
  assert.notEqual(property(images[0], "destination"), property(images[1], "destination"));
}

// Staging and runtime projection consume standalone publications with exact push CI.
export function validateReceipt(
  receipt: unknown,
  env: NodeJS.ProcessEnv,
  workflowSha = env.SOURCE_SHA,
): asserts receipt is [StandaloneReceiptImage, StandaloneReceiptImage] {
  validateImageReceipt(receipt, env, workflowSha, false);
}

export function hubRepositoryPath(image: string | undefined) {
  assert.match(
    image ?? "",
    /^docker\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
    "Set an explicit Docker Hub namespace/repository without a tag or digest.",
  );
  const [, namespace, name] = (image as string).split("/");
  return `/v2/namespaces/${namespace}/repositories/${name}`;
}

export function validateHubRepository(repo: unknown, image: string | undefined) {
  hubRepositoryPath(image);
  const [, namespace, name] = (image as string).split("/");
  assert.equal(property(repo, "namespace"), namespace);
  assert.equal(property(repo, "name"), name);
  assert.equal(
    property(repo, "is_private"),
    true,
    "Docker Hub repository must already exist and be private.",
  );
}

async function verifyProducer(env: NodeJS.ProcessEnv) {
  const publicationId = env.PUBLICATION_RUN_ID;
  assert.ok(publicationId && /^[1-9][0-9]*$/.test(publicationId));
  assert.match(env.SOURCE_SHA ?? "", /^[a-f0-9]{40}$/);
  const runPath = `repos/${repository}/actions/runs/${publicationId}`;
  const run = await github(runPath);
  const unified = property(run, "path") === releaseWorkflow;
  const headSha = property(run, "head_sha");
  assert.ok(typeof headSha === "string" && /^[a-f0-9]{40}$/.test(headSha));
  let jobs: unknown[] = [];
  if (unified) {
    assert.equal(env.PUBLICATION_ATTEMPT, "1");
    const workflow = await github(`repos/${repository}/actions/workflows/release-oce.yml`);
    validatePublicationRun(run, workflow, env, releaseWorkflow, headSha);
    jobs = await githubPages(`${runPath}/attempts/${env.PUBLICATION_ATTEMPT}/jobs`, "jobs");
    requireSuccessfulJob(jobs, "Publish / Aliases / aliases", headSha);
  } else {
    const { path, definition } = await readStandalonePublicationWorkflow(run, env.SOURCE_SHA);
    validatePublicationRun(run, definition, env, path, headSha);
  }
  // The release branch can be gone by promotion time. Its pinned commit must be
  // the exact version bump on the base recorded by the successful full release.
  const patch = unified ? patchSelection(jobs, headSha, env.SOURCE_SHA) : undefined;
  if (patch) {
    assert.equal(patch.imagesOnly, false, "Image-only releases cannot be promoted.");
    requireSuccessfulJob(jobs, "Approve release", headSha);
    requireSuccessfulJob(jobs, "Verify approval", headSha);
    validateContext(env, await github(`repos/${repository}`), promoteWorkflow);
    verifyPatchSource({ ...env, RELEASE_PATCH_BASE: patch.base });
  } else {
    await verifyMainSource(env, promoteWorkflow);
    if (unified && headSha !== env.SOURCE_SHA) {
      const history = await github(`repos/${repository}/compare/${env.SOURCE_SHA}...${headSha}`);
      assert.equal(
        property(history, "status"),
        "ahead",
        "Source must precede the release workflow.",
      );
    }
  }
  const comparison = await github(
    `repos/${repository}/compare/${patch?.base ?? env.SOURCE_SHA}...${env.GITHUB_WORKFLOW_SHA}`,
  );
  assert.ok(
    property(comparison, "status") === "ahead" || property(comparison, "status") === "identical",
    "Publication base must precede or match the promotion workflow.",
  );
  await verifyEnvironment();
  const artifacts = await githubPages(`${runPath}/artifacts`, "artifacts");
  const matches = artifacts.filter(
    (artifact) =>
      property(artifact, "name") ===
      `container-publication-${env.PUBLICATION_RUN_ID}-${env.PUBLICATION_ATTEMPT}`,
  );
  assert.equal(matches.length, 1, "The exact successful publication receipt is required.");
  const artifact = matches[0];
  assert.equal(property(artifact, "expired"), false);
  assert.equal(
    String(optionalProperty(property(artifact, "workflow_run"), "id")),
    env.PUBLICATION_RUN_ID,
  );
  assert.equal(optionalProperty(property(artifact, "workflow_run"), "head_sha"), headSha);
  const id = property(artifact, "id");
  assert.ok(typeof id === "number" && Number.isSafeInteger(id) && id > 0, "Invalid artifact ID.");
  return { artifactId: String(Number(id)), headSha, unified, jobs, patch };
}

function requireSuccessfulJob(jobs: unknown[], name: string, headSha: string) {
  const selected = jobs.filter((job) => property(job, "name") === name);
  assert.equal(selected.length, 1, `Expected one Release OCE job: ${name}.`);
  assert.equal(property(selected[0], "head_sha"), headSha);
  assert.equal(property(selected[0], "status"), "completed");
  assert.equal(property(selected[0], "conclusion"), "success");
}

async function hub(
  path: string,
  token: unknown,
  options: RequestInit = {},
  allowMissing = false,
): Promise<unknown> {
  const response = await fetch(`https://hub.docker.com${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (allowMissing && response.status === 404) {
    return undefined;
  }
  assert.equal(response.status, 200, `Docker Hub preflight failed (${response.status}).`);
  const body: Promise<unknown> = response.json();
  return body;
}

async function verifyHub(
  image: string | undefined,
  digest: string,
  tag: string,
  env: NodeJS.ProcessEnv,
) {
  const path = hubRepositoryPath(image);
  assert.ok(env.DOCKERHUB_USERNAME && env.DOCKERHUB_TOKEN, "Docker Hub credentials are required.");
  const auth = await hub("/v2/auth/token", undefined, {
    method: "POST",
    body: JSON.stringify({ identifier: env.DOCKERHUB_USERNAME, secret: env.DOCKERHUB_TOKEN }),
  });
  assert.ok(property(auth, "access_token"), "Docker Hub did not issue an access token.");
  validateHubRepository(await hub(path, property(auth, "access_token")), image);
  const existing = await hub(`${path}/tags/${tag}`, property(auth, "access_token"), {}, true);
  if (existing) {
    assert.equal(property(existing, "digest"), digest, "Refusing to overwrite a different digest.");
  }
  return existing !== undefined;
}

async function verifyImages(receipt: unknown, env: NodeJS.ProcessEnv) {
  const producer = await verifyProducer(env);
  assert.equal(producer.artifactId, env.ARTIFACT_ID, "Publication artifact identity changed.");
  if (producer.unified) {
    assert.ok(Array.isArray(receipt) && receipt.length === 2);
    const runId = property(receipt[0], "runId");
    assert.ok(typeof runId === "string" && /^[1-9][0-9]*$/.test(runId));
    if (producer.patch) {
      assert.equal(
        runId,
        producer.patch.producer,
        "The receipt must identify the approved patch run.",
      );
      for (const image of receipt) {
        assert.equal(
          property(image, "aliasTag"),
          producer.patch.alias,
          "The release alias changed.",
        );
      }
    }
    let workflowSha = producer.headSha;
    if (runId === env.PUBLICATION_RUN_ID) {
      requireSuccessfulJob(
        producer.jobs,
        "Full Integration / Full Integration Aggregate",
        workflowSha,
      );
      requireSuccessfulJob(producer.jobs, "Record qualified release", workflowSha);
    } else {
      workflowSha = await verifyReleasePreparation({
        ...env,
        RECOVERY_RUN_ID: runId,
        RELEASE_PATCH_BASE: producer.patch?.base,
        IMAGE_TAG: producer.patch?.alias,
        IMAGES_ONLY: "false",
      });
    }
    validateImageReceipt(receipt, { ...env, PUBLICATION_RUN_ID: runId }, workflowSha, true);
    return receipt;
  }
  validateReceipt(receipt, env, producer.headSha);
  await verifyCi({ ...env, CI_RUN_ID: receipt[0].ciRunId, CI_ATTEMPT: receipt[0].ciAttempt });
  return receipt;
}

async function promote(path: string | undefined, env: NodeJS.ProcessEnv) {
  const receipt: unknown = JSON.parse(await readFile(path as string, "utf8"));
  const images = await verifyImages(receipt, env);
  const targets = images.map((image) => ({
    ...image,
    hubImage: env[`DOCKERHUB_${image.image.toUpperCase()}_IMAGE`],
  }));
  assert.notEqual(
    property(targets[0], "hubImage"),
    property(targets[1], "hubImage"),
    "Use separate Docker Hub repositories.",
  );
  // Check both private destinations before transmitting either image.
  for (const image of targets) {
    await verifyGhcr(image.destination, image.digest, image.tag);
    await verifyHub(image.hubImage, image.digest, image.tag, env);
  }
  const authDirectory = await mkdtemp(join(tmpdir(), "enterprise-promotion-"));
  const authfile = join(authDirectory, "auth.json");
  try {
    skopeoLogin("ghcr.io", authfile, env.GITHUB_ACTOR, env.GH_TOKEN);
    skopeoLogin("docker.io", authfile, env.DOCKERHUB_USERNAME, env.DOCKERHUB_TOKEN);
    for (const image of targets) {
      await verifyImages(receipt, env);
      await verifyGhcr(image.destination, image.digest, image.tag);
      assert.equal(
        inspectDigest(`docker://${image.destination}:${image.tag}`, authfile),
        image.digest,
      );
      const exists = await verifyHub(image.hubImage, image.digest, image.tag, env);
      if (!exists) {
        skopeo(
          [
            "copy",
            "--all",
            "--preserve-digests",
            "--authfile",
            authfile,
            `docker://${image.destination}@${image.digest}`,
            `docker://${image.hubImage}:${image.tag}`,
          ],
          { stdio: "inherit" },
        );
      }
      assert.equal(
        inspectDigest(`docker://${image.hubImage}:${image.tag}`, authfile),
        image.digest,
      );
      await appendFile(
        env.GITHUB_STEP_SUMMARY as string,
        `- ${image.image}: \`${image.hubImage}@${image.digest}\`\n`,
      );
    }
  } finally {
    await rm(authDirectory, { recursive: true, force: true });
  }
}

async function main() {
  const [command, path] = process.argv.slice(2);
  if (command === "validate") {
    await appendFile(
      process.env.GITHUB_OUTPUT as string,
      `artifact_id=${(await verifyProducer(process.env)).artifactId}\n`,
    );
  } else if (command === "promote") {
    await promote(path, process.env);
  } else {
    throw new Error("Expected validate or promote.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error((error as { message: unknown }).message);
    process.exitCode = 1;
  });
}
