import assert from "node:assert/strict";
import test from "node:test";

import { renderChangelog } from "../../scripts/ci/release-changelog.ts";
import { preparePatchCheckout } from "../helpers/release-patch.ts";

test("release notes follow the pinned line after a squashed release and link each change once", async (t) => {
  const { git, checkout, base, source: previous } = await preparePatchCheckout(t);
  const commit = (message: string, ...parents: string[]) =>
    git(
      checkout,
      "commit-tree",
      `${base}^{tree}`,
      "-m",
      message,
      ...parents.flatMap((p) => ["-p", p]),
    );

  // The published commit and its squash on main share a base, but neither contains the other.
  const squash = commit("chore(release): record OCE 0.1.10 on main (#20)", base);
  const topic = commit("internal topic detail", squash);
  const merged = commit(
    "Merge pull request #21 from team/topic\n\nfeat(api): list projects\n\nPR details",
    squash,
    topic,
  );
  const fix = commit("Merge pull request #22: fix: remove stale items", merged);
  const repeated = commit("fix: remove stale items (#22)", fix);
  const docs = commit("docs: ![x](https://example.org) <b>@team</b> (#23)", repeated);
  const direct = commit("Adjust defaults", docs);
  const source = commit("Bump OCE to 0.1.11 for release run 456", direct);
  const later = commit("chore(release): add OCE 0.1.11 changelog", source);

  const cwd = process.cwd();
  try {
    process.chdir(checkout);
    const first = renderChangelog({
      version: "0.1.10",
      source: previous,
      previous: base,
      index: "",
    });
    const input = { version: "0.1.11", source, previous, index: first.index };
    const { page, index } = renderChangelog(input);
    const repo = "https://github.com/openclaw/openclaw-enterprise";
    assert.match(page, /## Features\n\n- feat\(api\): list projects/u);
    assert.ok(page.includes(`[#21](${repo}/pull/21)`));
    assert.match(page, /## Fixes\n\n- fix: remove stale items/u);
    assert.equal(page.split("/pull/22)").length, 2);
    assert.ok(page.includes(`[#23](${repo}/pull/23)`));
    assert.ok(
      page.includes(`Adjust defaults ([${direct.slice(0, 12)}](${repo}/commit/${direct}))`),
    );
    assert.doesNotMatch(
      page,
      /@team|!\[x\]|<b>|https:\/\/example|PR details|internal topic|record OCE|Bump OCE|selected change|Rename package/u,
    );
    assert.ok(
      index.includes(
        `[0.1.11](CHANGELOG/0.1.11.md) · [${source.slice(0, 12)}](${repo}/commit/${source})`,
      ),
    );
    assert.ok(index.indexOf("0.1.11.md") < index.indexOf("0.1.10.md"));
    assert.deepEqual(renderChangelog({ ...input, index }), { page, index });
    assert.throws(
      () => renderChangelog({ ...input, index, source: later }),
      /another release source/u,
    );
    const empty = renderChangelog({ version: "0.1.12", previous: source, source: later, index });
    assert.match(empty.page, /No changes since the previous release/u);
  } finally {
    process.chdir(cwd);
  }
});
