import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { CleanupRegistrar } from "./cleanup-registrar.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

const repo = { full_name: "openclaw/openclaw-enterprise", private: false, default_branch: "main" };

export async function githubReads(directory: string) {
  const fixture = join(directory, "metadata.mjs");
  // Supply only observed read API shapes. The shipped commands write and read
  // the qualification manifest. Any lookup of a push CI run or workflow fails.
  await writeFile(
    fixture,
    `
    globalThis.fetch = async (url, options) => {
      const {origin, pathname} = new URL(url);
      const metadata = JSON.parse(process.env.RELEASE_API);
      if (origin !== "https://api.github.com" || options?.method && options.method !== "GET" || !Object.hasOwn(metadata, pathname)) {
        throw new Error("Unexpected request " + url);
      }
      return Response.json(metadata[pathname]);
    };
  `,
  );
  return fixture;
}

// Give the release commands the real ZIP format without fetching a GitHub artifact.
export async function servePatchProof(root: string, proof: string) {
  await writeFile(join(root, "gh"), '#!/bin/sh\ncat "$HOME/patch.zip"\n', { mode: 0o700 });
  await writeFile(join(root, "patch.json"), proof);
  const archive = execFileSync("zip", ["-q", "-", "patch.json"], { cwd: root });
  await writeFile(join(root, "patch.zip"), archive);
  return `sha256:${createHash("sha256").update(archive).digest("hex")}`;
}

export async function preparePatchCheckout(t: CleanupRegistrar, imagesOnly = true) {
  const root = await temporaryDirectory(t, "oce-release-patch-");
  const origin = join(root, "origin.git");
  const checkout = join(root, "checkout");
  const chart = "deploy/helm/openclaw-enterprise/Chart.yaml";
  const fixture = await githubReads(root);
  // The release commands perform actual pushes and fetches. Restrict Git to local paths
  // and isolate the test from the checkout's credentials, hooks and signing settings.
  const env = {
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_REPOSITORY: repo.full_name,
    GITHUB_WORKFLOW_REF: repo.full_name + "/.github/workflows/release-oce.yml@refs/heads/main",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REF_PROTECTED: "true",
    PUBLISH: "true",
    PATH: process.env.PATH,
    HOME: root,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Release test",
    GIT_AUTHOR_EMAIL: "release@example.invalid",
    GIT_COMMITTER_NAME: "Release test",
    GIT_COMMITTER_EMAIL: "release@example.invalid",
    GH_TOKEN: "fixture",
    IMAGES_ONLY: String(imagesOnly),
    BUMP_PATCH: "true",
    IMAGE_TAG: "",
    GITHUB_EVENT_PATH: join(root, "event.json"),
    GITHUB_OUTPUT: join(root, "output"),
    GITHUB_STEP_SUMMARY: join(root, "summary"),
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  git(root, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(root, "init", "--quiet", "--initial-branch=main", checkout);
  git(checkout, "remote", "add", "origin", origin);
  await mkdir(join(checkout, "deploy/helm/openclaw-enterprise"), { recursive: true });
  const manifest = (name: string, version: string) =>
    JSON.stringify({ name, private: true, license: "MIT", type: "module", version }, null, 2) +
    "\n";
  await writeFile(join(checkout, "package.json"), manifest("original", "0.1.9"));
  await writeFile(join(checkout, chart), 'version: 0.1.9\nappVersion: "0.1.9"\n');
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "Release base");
  git(checkout, "push", "-q", "origin", "main");
  const base = git(checkout, "rev-parse", "HEAD");
  await writeFile(
    env.GITHUB_EVENT_PATH,
    JSON.stringify({
      inputs: {
        source_sha: base,
        bump_patch: "true",
        publish: "true",
        images_only: String(imagesOnly),
        image_tag: "",
        recovery_run_id: "",
      },
    }),
  );
  const command = (
    cwd: string,
    operation: "create" | "wait" | "check" | "admit",
    changed: NodeJS.ProcessEnv = {},
    metadata: Record<string, unknown> = {},
  ) => {
    const scripts = {
      create: "release-patch.ts",
      wait: "release-patch.ts",
      check: "release-source.ts",
      admit: "release-oce.ts",
    };
    const script = scripts[operation];
    writeFileSync(env.GITHUB_OUTPUT, "");
    const result = spawnSync(
      process.execPath,
      ["--import", fixture, resolve("scripts/ci", script), operation],
      {
        cwd,
        env: {
          ...env,
          GITHUB_WORKFLOW_SHA: base,
          GITHUB_SHA: base,
          SOURCE_SHA: base,
          RELEASE_API: JSON.stringify(metadata),
          ...changed,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    assert.equal(result.error, undefined);
    return result;
  };
  const output = async (key: string) => {
    const lines = (await readFile(env.GITHUB_OUTPUT, "utf8")).trim().split("\n");
    const line = lines.find((entry) => entry.startsWith(key + "="));
    assert.ok(line, `Missing ${key} output`);
    return line.slice(key.length + 1);
  };
  const api = "/repos/" + repo.full_name;
  const mainMetadata = {
    [api]: repo,
    [api + "/compare/" + base + "...main"]: { status: "identical" },
  };
  const created = command(checkout, "create", {}, mainMetadata);
  assert.equal(created.status, 0, created.stderr);
  const source = await output("source");
  const branch = "release/patch-0.1.10";
  assert.equal(git(origin, "rev-parse", "refs/heads/" + branch), source);
  // An unrelated edit to the same manifest must survive the squash without shipping.
  await writeFile(join(checkout, "package.json"), manifest("later", "0.1.9"));
  git(checkout, "commit", "-qam", "Rename package on main");
  git(checkout, "merge", "--squash", "--quiet", source);
  git(checkout, "commit", "-qm", "Merge version PR");
  const merge = git(checkout, "rev-parse", "HEAD");
  git(checkout, "commit", "--allow-empty", "-qm", "Advance main after merge");
  git(checkout, "push", "-q", "origin", "main");
  const pr = 42;
  const ref = `refs/pull/${pr}/head`;
  git(origin, "update-ref", ref, source);
  git(origin, "update-ref", "-d", "refs/heads/" + branch);
  const pull = {
    number: pr,
    state: "closed",
    merged: true,
    merged_at: new Date().toISOString(),
    merge_commit_sha: merge,
    head: { repo, ref: branch, sha: source },
    base: { repo, ref: "main", sha: git(checkout, "rev-parse", merge + "^") },
  };
  git(checkout, "checkout", "--quiet", "--detach", base);
  const observed = {
    ...mainMetadata,
    [api + "/pulls"]: [pull],
    [api + "/compare/" + base + "...main"]: { status: "ahead" },
    [api + "/pulls/" + pr]: pull,
    [api + "/compare/" + merge + "...main"]: { status: "ahead" },
  };
  const wait = { PATCH_SOURCE: source, PATCH_DEADLINE: await output("deadline") };
  const merged = command(checkout, "wait", wait, observed);
  assert.equal(merged.status, 0, merged.stderr);
  assert.equal(await output("source"), source);
  const proof = await output("proof");
  return {
    root,
    origin,
    checkout,
    base,
    source,
    merge,
    pr,
    branch,
    pull,
    observed,
    git,
    env,
    proof,
    ref,
    wait,
    command,
    output,
    api,
    manifest,
    chart,
  };
}
