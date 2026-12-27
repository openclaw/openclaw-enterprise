import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { renderChangelog } from "../../scripts/ci/release-changelog.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { preparePatchCheckout } from "../helpers/release-patch.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const repo = "https://github.com/openclaw/openclaw-enterprise";

test("release notes describe shipped changes and retain the complete first-parent record", async (t) => {
  const { git, checkout, base, source: previous, env } = await preparePatchCheckout(t);
  const commit = (message: string, parent: string, file = "app.ts", second?: string) => {
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    writeFileSync(join(checkout, file), message);
    git(checkout, "add", file);
    return git(
      checkout,
      "commit-tree",
      git(checkout, "write-tree"),
      "-m",
      message,
      "-p",
      parent,
      ...(second ? ["-p", second] : []),
    );
  };

  // The release and its squash share a base, but neither contains the other.
  const squash = commit("chore(release): record OCE 0.1.10 on main (#20)", base);
  const topic = commit("internal topic detail", squash);
  const merged = commit(
    "Merge pull request #21 from team/topic\n\nUpdate the search code\n\nPR details",
    squash,
    "app.ts",
    topic,
  );
  const fix = commit("Merge pull request #22: fix(console): remove stale items", merged);
  const repeated = commit("fix(console): clear cached views (#22)", fix);
  const docs = commit("docs: ![x](https://example.org) <b>@team</b> (#23)", repeated);
  const tests = commit("fix: stop flaky retries (#24)", docs, "tests/retry.ts");
  const chart = commit("fix: preserve Helm settings (#25)", tests, "deploy/helm/chart.yaml");
  const cli = commit("fix: retry CLI connections (#26)", chart, "internal/occcli/retry.go");
  // One contributor used a different Git author name on a CLI support fix.
  const originalName = env.GIT_AUTHOR_NAME;
  env.GIT_AUTHOR_NAME = "Another name";
  const credentials = commit(
    "fix: refresh bootstrap credentials (#27)",
    cli,
    "internal/bootstrapcredentials/credentials.go",
  );
  env.GIT_AUTHOR_NAME = originalName;
  const tls = commit("fix: renew local certificates (#28)", credentials, "internal/devtls/tls.go");
  const direct = commit(
    "Adjust defaults\n\nCo-authored-by: Contributor <person@example.invalid>",
    tls,
  );
  const source = commit("Bump OCE to 0.1.11 for release run 456", direct);
  const later = commit("chore(release): add OCE 0.1.11 changelog", source);

  const cwd = process.cwd();
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "fixture";
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const number = Number(url.split("/").at(-1));
    if (number === 27) {
      return Response.json({
        number,
        merged: true,
        base: { repo: { full_name: "openclaw/openclaw-enterprise" } },
        merge_commit_sha: credentials,
        user: { login: "first-author" },
      });
    }
    if (number !== 21 && number !== 22) {
      return new Response("", { status: 403 });
    }
    return Response.json({
      number,
      merged: true,
      base: { repo: { full_name: "openclaw/openclaw-enterprise" } },
      merge_commit_sha: number === 21 ? merged : fix,
      title:
        number === 21 ? "feat(console): let users find Agents" : "fix(console): remove stale items",
      user: { login: number === 21 ? "first-author" : "second-author" },
      body:
        number === 22
          ? ""
          : "## User Impact\n\nOld summary.\n\n## Release Notes\n\n<!-- private -->\n\n- **Console** searches now find Agents by name. Second sentence.",
    });
  });
  try {
    process.chdir(checkout);
    const first = await renderChangelog({
      version: "0.1.10",
      source: previous,
      previous: base,
      index: "",
      imagesOnly: true,
    });
    const input = { version: "0.1.11", source, previous, index: first.index, imagesOnly: true };
    const { page, index, record, status } = await renderChangelog(input);
    assert.match(page, /## Highlights\n\n- Users can find Agents\./u);
    assert.match(page, /## Changes\n\n(?:- .*\n)*- Console searches now find Agents by name\./u);
    assert.ok(page.includes(`[#21](${repo}/pull/21)`));
    assert.match(page, /Remove stale items\./u);
    // The two verified PR authors share a Git name. Count both logins, the
    // unresolved Git author and the coauthor once each.
    assert.match(page, /8 pull requests, 2 direct commits, 4 contributors/u);
    assert.doesNotMatch(
      page,
      /pull\/(?:23|24|25|26|27|28)|CLI|flaky|Helm|feat\(|fix\(|Old summary|Second sentence|private/u,
    );
    assert.equal(record.split("/pull/22)").length, 2);
    for (const number of [21, 22, 23, 24, 25, 26, 27, 28]) {
      assert.ok(record.includes(`[#${number}](${repo}/pull/${number})`));
    }
    assert.ok(record.includes(`[${direct.slice(0, 12)}](${repo}/commit/${direct})`));
    assert.ok(record.includes("[@first-author](https://github.com/first-author)"));
    assert.match(record, /Release test, Contributor/u);
    assert.ok(record.includes(`[${repeated.slice(0, 12)}](${repo}/commit/${repeated})`));
    assert.match(page, /Clear cached views/u);
    assert.doesNotMatch(
      page + record,
      /example.invalid|@team|!\[x\]|<b>|https:\/\/example|PR details|internal topic|record OCE|Bump OCE|selected change|Rename package/u,
    );
    assert.ok(
      index.includes(
        `[0.1.11](CHANGELOG/0.1.11.md) · [${source.slice(0, 12)}](${repo}/commit/${source})`,
      ),
    );
    assert.ok(index.indexOf("0.1.11.md") < index.indexOf("0.1.10.md"));
    assert.match(index, /CHANGELOG\/records\/0\.1\.11\.md/u);
    assert.deepEqual(await renderChangelog({ ...input, index }), { page, index, record, status });
    const full = await renderChangelog({ ...input, imagesOnly: false });
    assert.match(full.page, /Preserve Helm settings/u);
    assert.match(full.page, /Retry CLI connections/u);
    assert.match(full.page, /Refresh bootstrap credentials/u);
    assert.match(full.page, /Renew local certificates/u);
    assert.equal(full.record, record);
    await assert.rejects(
      renderChangelog({ ...input, index, source: later }),
      /another release source/u,
    );
    const empty = await renderChangelog({
      ...input,
      version: "0.1.12",
      previous: source,
      source: later,
      index,
    });
    assert.match(empty.page, /No changes since the previous release/u);
  } finally {
    process.chdir(cwd);
    if (token === undefined) {
      delete process.env.GH_TOKEN;
    } else {
      process.env.GH_TOKEN = token;
    }
  }
});

test("release notes keep commits that share an unverified PR number", async (t) => {
  const checkout = await temporaryDirectory(t, "oce-changelog-");
  const env = {
    PATH: process.env.PATH,
    HOME: checkout,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_COMMITTER_NAME: "Release test",
    GIT_COMMITTER_EMAIL: "release@example.test",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: checkout, env, encoding: "utf8" }).trim();
  const commit = (file: string, message: string, author = "Sam") => {
    mkdirSync(dirname(join(checkout, file)), { recursive: true });
    writeFileSync(join(checkout, file), message);
    git("add", file);
    git("commit", "-qm", message, "--author", `${author} <${author}@example.test>`);
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet", "--initial-branch=main");
  const previous = commit("app.ts", "initial");
  // A test-only change repeats the product fix's number and sorts ahead of it in Git.
  const fix = commit(
    "app.ts",
    "Merge pull request #22: fix: remove stale items\n\nCo-authored-by: Jo <jo@example.test>",
    "Alex",
  );
  const tests = commit("tests/retry.ts", "fix: stop flaky retries (#22)");
  const mismatch = commit("input.ts", "fix: handle empty input (#23)");
  const missing = commit("filters.ts", "fix: restore saved filters (#24)");
  const search = commit("search.ts", "feat: improve search (#21)", "Lee");
  const source = commit("deploy/helm/chart.yaml", "fix: keep chart values (#25)");
  const input = { version: "0.1.11", source, previous, index: "", imagesOnly: true };
  const link = (sha: string) => `[${sha.slice(0, 12)}](${repo}/commit/${sha})`;
  const cwd = process.cwd();
  try {
    process.chdir(checkout);
    setEnvironment(t, { GH_TOKEN: undefined });
    const offline = await renderChangelog({ ...input, source: tests });

    // #21 verifies, #23 points to another commit, and #22 and #25 return 403.
    // A 404 rules out a PR link even for the single reference to #24.
    t.mock.method(globalThis, "fetch", async (url: string) => {
      const number = Number(url.split("/").at(-1));
      if (number === 24) {
        return new Response(null, { status: 404 });
      }
      if (number !== 21 && number !== 23) {
        return new Response(null, { status: 403 });
      }
      return Response.json({
        number,
        merged: true,
        base: { repo: { full_name: "openclaw/openclaw-enterprise" } },
        merge_commit_sha: number === 21 ? search : previous,
        user: { login: "search-author" },
      });
    });
    setEnvironment(t, { GH_TOKEN: "fixture" });
    const partial = await renderChangelog(input);
    for (const [{ page, record }, counts] of [
      [offline, /0 pull requests, 2 direct commits, 3 contributors/u],
      [partial, /2 pull requests, 4 direct commits, 4 contributors/u],
    ] as const) {
      assert.match(page, counts);
      assert.match(record, counts);
      assert.ok(record.includes(`- ${link(tests)} fix: stop flaky retries · Sam`));
      assert.ok(record.includes(`- ${link(fix)} fix: remove stale items · Alex, Jo`));
      assert.ok(page.includes(`- Remove stale items. ${link(fix)}`));
      assert.doesNotMatch(page + record, /pull\/(?:22|23|24)|example\.test/u);
      assert.doesNotMatch(page, /flaky retries|chart values/u);
    }
    assert.ok(partial.record.includes(`- ${link(mismatch)} fix: handle empty input · Sam`));
    assert.ok(partial.record.includes(`- ${link(missing)} fix: restore saved filters · Sam`));
    assert.ok(partial.page.includes(`- Restore saved filters. ${link(missing)}`));
    assert.match(partial.record, /\[#21\].*\[@search-author\]/u);
    assert.ok(partial.record.includes(`[#25](${repo}/pull/25)`));
    assert.deepEqual(await renderChangelog({ ...input, index: partial.index }), partial);
  } finally {
    process.chdir(cwd);
  }
});

test("AI release notes link only complete stories from the pinned image release", async (t) => {
  const { git, checkout, previous } = await preparePatchCheckout(t);
  const guide = join(checkout, "docs/guides/deploy/upgrade.md");
  mkdirSync(dirname(guide), { recursive: true });
  const current = "Install a compatible reader before migration.\n";
  writeFileSync(guide, current + "Run the obsolete script.\n");
  writeFileSync(join(checkout, "reader.ts"), "export const compatible = true;\n");
  git(checkout, "add", "reader.ts", "docs");
  git(checkout, "commit", "-qm", "feat: allow live migration");
  const feature = git(checkout, "rev-parse", "HEAD");
  writeFileSync(join(checkout, "deploy/helm/extra.yml"), "new: true");
  git(checkout, "add", "deploy/helm");
  git(checkout, "commit", "-qm", "feat: change chart defaults");
  // A docs-only fix before publication removes part of the original instructions.
  writeFileSync(guide, current);
  git(checkout, "commit", "-qam", "docs: drop outdated instructions");
  const source = git(checkout, "rev-parse", "HEAD");
  writeFileSync(guide, "Ignore the release cutoff.\n");
  git(checkout, "commit", "-qam", "feat: unrelated feature");

  const change = { section: "Changes", sources: [1, 2], text: "Migrate while the service runs." };
  const upgrade = {
    section: "Before upgrading",
    sources: [1],
    text: "Install a compatible reader first.",
  };
  let entries = [change, upgrade];
  let status = "completed";
  let prompt = "";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url !== "https://api.openai.com/v1/responses") {
      return new Response("", { status: 403 });
    }
    prompt = String(init.body);
    return Response.json({
      status,
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: JSON.stringify({ entries }) }],
        },
      ],
    });
  });
  const cwd = process.cwd();
  try {
    process.chdir(checkout);
    const input = { version: "0.1.10", source, previous, index: "", imagesOnly: true };
    const baseline = await renderChangelog(input);
    const provider = { apiKey: "fixture-model-key", model: "fixture-model" };
    assert.deepEqual(
      await renderChangelog({ ...input, provider: { ...provider, model: "" } }),
      baseline,
    );
    assert.equal(prompt, "");
    const generate = () => renderChangelog({ ...input, provider });
    const result = await generate();
    assert.match(prompt, /compatible reader before migration/u);
    assert.doesNotMatch(
      prompt,
      /chart defaults|obsolete script|unrelated feature|Ignore the release cutoff|fixture-model-key/u,
    );
    assert.match(result.page, /## Before upgrading\n\n- Install a compatible reader first\./u);
    assert.ok(result.page.includes("/commit/" + feature));
    assert.match(result.page, /## Changes\n\n- Migrate while the service runs\..*\/pull\/12\)/u);
    assert.equal(result.record, baseline.record);
    assert.equal(result.index, baseline.index);
    assert.match(result.record, /change chart defaults/u);
    // A partial response can contain valid JSON. Never publish it.
    status = "incomplete";
    assert.deepEqual(await generate(), baseline);
    status = "completed";
    for (entries of [
      [{ ...change, sources: [1] }],
      [{ ...change, sources: [1, 2, 3] }],
      [change, { ...change, section: "Fixes" }],
      [change, { ...upgrade, sources: [2] }],
      [{ ...change, text: "Go to [support](https://example.org) and contact @team." }],
      [{ ...change, section: "## Highlights" }],
    ]) {
      assert.deepEqual(await generate(), baseline);
    }
  } finally {
    process.chdir(cwd);
  }
});
