// Keep only the immutable controller selected by the completed smoke, outside its secret-bearing work directory.
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  digestPattern,
  field,
  integerPattern,
  match,
  repository,
  shaPattern,
} from "../container-release/metadata.ts";
import { verifyOciImage } from "../container-release/oci.ts";
import { skopeo } from "../container-release/registry.ts";
import { runtimeNodeBaseImage } from "../fixture-support-images.ts";
import { cacheEpoch, hasControllerTime, nodeBaseImage } from "./images.ts";
import { registry, root } from "./process.ts";
import { kubectl, type LocalSetup } from "./setup.ts";

const platform = "linux/amd64";
const workflow = `${repository}/.github/workflows/ci.yml@refs/heads/main`;

export async function installedControllerDigest(stack: LocalSetup, reference: string | undefined) {
  const prefix = `${registry}/oce-smoke/controller@`;
  assert.ok(
    reference && reference.startsWith(prefix),
    "Expected the smoke controller from this slot",
  );
  const digest = reference.slice(prefix.length);
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  const options = { signal: AbortSignal.timeout(30_000) };
  const deployment = "deployment/openclaw-enterprise-api";
  const namespace = ["-n", stack.state.platformNamespace];
  const installed = await kubectl(
    stack,
    [
      ...namespace,
      "get",
      deployment,
      "-o",
      'jsonpath={.spec.template.spec.containers[?(@.name=="api")].image}',
    ],
    options,
  );
  assert.equal(
    installed.stdout.trim(),
    reference,
    "Installed API must select the smoke controller",
  );
  const shell = await kubectl(
    stack,
    [
      ...namespace,
      "exec",
      deployment,
      "-c",
      "api",
      "--",
      "cat",
      "/app/apps/controller/src/console/index.html",
    ],
    options,
  );
  const stamp = /<meta name="occ-build-revision" content="([^"]*)" \/>/.exec(shell.stdout)?.[1];
  assert.match(process.env.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/);
  assert.equal(
    stamp,
    process.env.GITHUB_SHA,
    "Installed Console must carry the smoke source revision",
  );
  return digest;
}

async function controllerArtifact(layout: string, retain: boolean) {
  // The caller supplies the source, run, attempt and smoke digest independently of the download.
  const {
    GITHUB_SHA: sourceSha,
    GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt,
    IMAGE_DIGEST: digest,
  } = process.env;
  match(sourceSha, shaPattern, "Expected the exact main push SHA");
  match(runId, integerPattern, "Expected the producing workflow run");
  match(attempt, integerPattern, "Expected the producing attempt");
  match(digest, digestPattern, "Expected the controller digest selected by the successful smoke");
  if (retain) {
    assert.equal(process.env.GITHUB_EVENT_NAME, "push");
    assert.equal(process.env.GITHUB_WORKFLOW_REF, workflow);
    assert.equal(process.env.GITHUB_WORKFLOW_SHA, sourceSha);
    await mkdir(layout, { mode: 0o700 });
    skopeo(
      [
        "copy",
        "--src-no-creds",
        "--src-tls-verify=false",
        "--preserve-digests",
        `docker://${registry}/oce-smoke/controller@${digest}`,
        `oci:${layout}`,
      ],
      { timeout: 120_000 },
    );
  }

  const {
    manifest,
    configDigest,
    configLabels: labels,
    blobs,
  } = await verifyOciImage(layout, platform, digest);
  assert.equal(
    manifest.digest,
    digest,
    "The smoke must select a single image manifest, not an index",
  );
  assert.equal(
    field(labels, "org.opencontainers.image.revision"),
    sourceSha,
    "Controller revision mismatch",
  );
  assert.equal(
    field(labels, "org.opencontainers.image.source"),
    `https://github.com/${repository}`,
    "Controller source mismatch",
  );

  // Upload only referenced blobs. Keep the one-day transfer bounded even if an image grows.
  const files = [...blobs.keys()].map((value) => value.slice(7)).sort();
  assert.deepEqual(
    (await readdir(join(layout, "blobs/sha256"))).sort(),
    files,
    "Unreferenced smoke controller blob",
  );
  let bytes = 0;
  for (const path of [...blobs.values(), join(layout, "oci-layout"), join(layout, "index.json")]) {
    bytes += (await lstat(path)).size;
  }
  assert.ok(bytes <= 512 * 1024 * 1024, "Smoke controller exceeds the 512 MiB retention limit");
  const receipt = {
    sourceSha,
    workflow,
    workflowSha: sourceSha,
    runId,
    attempt,
    image: "controller",
    target: "runtime",
    nodeBaseImage,
    nodeRuntimeBaseImage: runtimeNodeBaseImage(await readFile(join(root, "Dockerfile"), "utf8")),
    sourceDateEpoch: cacheEpoch,
    platform,
    digest,
    configDigest,
  };
  const file = join(layout, "smoke.json");
  if (retain) {
    await writeFile(file, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  } else {
    assert.ok(
      constants.O_NOFOLLOW && constants.O_NONBLOCK,
      "Verify the smoke receipt on a host that supports O_NOFOLLOW and O_NONBLOCK, such as Linux",
    );
    await using handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    assert.ok(info.isFile() && info.nlink === 1, "Expected a regular smoke receipt without links");
    assert.deepEqual(JSON.parse(await handle.readFile("utf8")), receipt, "Smoke receipt mismatch");
  }
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, directory] = process.argv.slice(2);
  if (command === "has-time" && process.argv.length === 3) {
    process.exitCode = hasControllerTime() ? 0 : 1;
  } else {
    assert.ok(
      (command === "retain" || command === "verify") && directory && process.argv.length === 4,
      "Usage: node scripts/ci/first-agent-smoke/controller-artifact.ts has-time | retain|verify <layout>",
    );
    console.log(JSON.stringify(await controllerArtifact(resolve(directory), command === "retain")));
  }
}
