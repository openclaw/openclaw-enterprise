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
    import { execFileSync } from "node:child_process";
    import { appendFileSync } from "node:fs";
    globalThis.fetch = async (url, options) => {
      const {origin, pathname} = new URL(url);
      const metadata = JSON.parse(process.env.RELEASE_API);
      if (origin === "https://api.openai.com" && pathname === "/v1/responses" && options?.method === "POST") {
        const headers = new Headers(options.headers);
        const key = process.env.CHANGELOG_OPENAI_API_KEY;
        if (!key || headers.get("authorization") !== "Bearer " + key) {
          appendFileSync(process.env.HIGHLIGHT_REQUEST_FILE, "Unauthorized");
          return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
        }
        appendFileSync(process.env.HIGHLIGHT_REQUEST_FILE, options.body + "\\n");
        const status = Number(process.env.HIGHLIGHT_STATUS);
        if (status !== 200) return Response.json({error:{message:"Unavailable: " + key}}, {status});
        const text = JSON.stringify({entries:[{section:"Fixes",text:"Operators can check deployment status.",sources:[1]}]});
        return Response.json({
          status:"completed",
          output:[{type:"message",role:"assistant",content:[{type:"output_text",text}]}],
        });
      }
      if (origin === "https://api.github.com" && process.env.PR_REQUEST_FILE && options?.method === "POST") {
        const body = JSON.parse(options.body);
        appendFileSync(process.env.PR_REQUEST_FILE, JSON.stringify({ url, ...body }) + "\\n");
        if (options.headers.Authorization !== "Bearer " + process.env.PR_TOKEN) throw new Error("Wrong PR token");
        const sha = execFileSync("git", ["ls-remote", "origin", "refs/heads/" + body.head], { encoding:"utf8" }).split("\\t")[0];
        return Response.json({ ...metadata[pathname], head: {sha} }, { status: Number(process.env.PR_STATUS) });
      }
      if (origin !== "https://api.github.com" || options?.method && options.method !== "GET" || !Object.hasOwn(metadata, pathname)) {
        throw new Error("Unexpected request " + url);
      }
      return Response.json(metadata[pathname]);
    };
  `,
  );
  return fixture;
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
    CHANGELOG_OPENAI_API_KEY: "",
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
  git(checkout, "commit", "-qm", "feat: older entry (#11)");
  const previous = git(checkout, "rev-parse", "HEAD");
  await writeFile(join(checkout, "settings.ts"), "export const selected = true;\n");
  git(checkout, "add", "settings.ts");
  git(checkout, "commit", "-qm", "fix: selected change (#12)");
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
    operation: "create" | "check" | "admit" | "closeout",
    changed: NodeJS.ProcessEnv = {},
    metadata: Record<string, unknown> = {},
  ) => {
    const scripts = {
      create: "release-patch.ts",
      closeout: "release-patch.ts",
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
  // The real remote already has a branch named release, which blocks release/*.
  git(origin, "branch", "release", base);
  const created = command(checkout, "create", {}, mainMetadata);
  assert.equal(created.status, 0, created.stderr);
  assert.equal(git(origin, "rev-parse", "refs/heads/release"), base);
  const source = await output("source");
  const branch = "release-patch-0.1.10";
  const ref = "refs/heads/" + branch;
  assert.equal(git(origin, "rev-parse", ref), source);

  // An unrelated change to the same file on main must never enter the release.
  await writeFile(join(checkout, "package.json"), manifest("later", "0.1.9"));
  git(checkout, "commit", "-qam", "fix: Rename package on main (#13)");
  git(checkout, "push", "-q", "origin", "main");
  git(checkout, "checkout", "--quiet", "--detach", base);
  const observed = {
    ...mainMetadata,
    [api + "/compare/" + base + "...main"]: { status: "ahead" },
  };
  return {
    root,
    origin,
    checkout,
    base,
    previous,
    source,
    branch,
    observed,
    git,
    env,
    ref,
    command,
    output,
    api,
    manifest,
    chart,
  };
}

// A publication before patch releases has no branch selection job. Give the
// workflow its real receipt archive without making any GitHub requests.
export async function previousReceipt(
  root: string,
  sourceSha: string,
  run: { id: number; head_sha: string },
) {
  const receipt = ["controller", "runtime"].map((image) => ({
    image,
    sourceSha,
    tag: "sha-" + sourceSha,
    digest: "sha256:" + "a".repeat(64),
  }));
  await writeFile(join(root, "publication.json"), JSON.stringify(receipt));
  const archive = execFileSync("zip", ["-q", "-", "publication.json"], { cwd: root });
  await writeFile(join(root, "receipt.zip"), archive);
  await writeFile(join(root, "gh"), '#!/bin/sh\ncat "$HOME/receipt.zip"\n', { mode: 0o700 });
  return {
    id: 789,
    name: `container-publication-${run.id}-1`,
    expired: false,
    digest: "sha256:" + createHash("sha256").update(archive).digest("hex"),
    workflow_run: { id: run.id, head_sha: run.head_sha },
  };
}
