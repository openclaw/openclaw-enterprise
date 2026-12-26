import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { openclawBuildArguments, readOpenclawSource } from "../lib/openclaw-source.ts";
import { loopbackImageRegistry } from "./k3d-quickstart/loopback-image-registry.ts";
import { record } from "./records.ts";

const incumbent = process.env.OCC_TEST_UPGRADE_INCUMBENT_SOURCE;
const evidence = process.env.OCC_TEST_UPGRADE_EVIDENCE;
const githubEnv = process.env.GITHUB_ENV;
assert.ok(incumbent && evidence && githubEnv);
const head = (root: string, ref: string) =>
  execFileSync("git", ["rev-parse", "--verify", ref], { cwd: root, encoding: "utf8" }).trim();
const candidate = process.cwd();
const revision = head(candidate, "HEAD");
assert.equal(revision, process.env.GITHUB_SHA);
const previous = head(incumbent, "HEAD");
assert.equal(previous, head(candidate, "HEAD^1"));
const owner = `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT}`;
const { docker, start, publish } = loopbackImageRegistry(owner, Date.now() + 75 * 60_000);
const endpoint = await start();

async function build(
  root: string,
  role: "controller" | "runtime" | "upgrade-controller",
  sha: string,
) {
  const tag = `localhost/oce-upgrade/${role}:${owner}`;
  let args: string[];
  if (role === "runtime") {
    const openclaw = await readOpenclawSource(join(root, "deploy/runtime/openclaw-source.json"));
    args = ["--file", join(root, "deploy/runtime/Dockerfile"), ...openclawBuildArguments(openclaw)];
  } else {
    const manifest = record(
      JSON.parse(
        await readFile(join(root, "scripts/ci/test-suites/images-packaging.json"), "utf8"),
      ),
    );
    const base = record(record(manifest.prepare).defaultEnv).NODE_BASE_IMAGE;
    assert.ok(typeof base === "string" && /@sha256:[a-f0-9]{64}$/.test(base));
    args = [
      "--file",
      join(root, "Dockerfile"),
      "--target",
      "runtime",
      "--build-arg",
      `NODE_BASE_IMAGE=${base}`,
    ];
  }
  docker(
    [
      "buildx",
      "build",
      "--load",
      "--provenance=false",
      "--sbom=false",
      "--build-arg",
      "SOURCE_DATE_EPOCH=0",
      "--build-arg",
      `OCC_BUILD_REVISION=${sha}`,
      "--label",
      `org.opencontainers.image.revision=${sha}`,
      ...args,
      "--tag",
      tag,
      root,
    ],
    { timeoutMs: 40 * 60_000 },
  );
  return publish(endpoint, role, tag, sha);
}

// Local Setup requires the controller and runtime to come from its checkout.
// Build that pair once; only the controller changes in the actual upgrade.
const initialController = await build(incumbent, "controller", previous);
const runtime = await build(incumbent, "runtime", previous);
const nextController = await build(candidate, "upgrade-controller", revision);
assert.notEqual(initialController.split("@")[1], nextController.split("@")[1]);
const receipt = {
  incumbent: { sourceSha: previous, controller: initialController },
  candidate: { sourceSha: revision, controller: nextController },
  runtime,
};
await writeFile(join(evidence, "images.json"), JSON.stringify(receipt, null, 2) + "\n", {
  mode: 0o600,
});
await appendFile(
  githubEnv,
  `OCC_TEST_UPGRADE_INCUMBENT_IMAGE=${initialController}\nOCC_TEST_UPGRADE_CANDIDATE_IMAGE=${nextController}\nOCC_TEST_UPGRADE_RUNTIME_IMAGE=${runtime}\n`,
);
