import assert from "node:assert/strict";
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import Type from "typebox";
import { Check } from "typebox/value";
import { createDocsParser } from "../../scripts/docs-site/parser-boundary.ts";
import { checkMarkdownWordCounts, countMarkdownWords } from "../../scripts/docs-site/word-count.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(root, "scripts/docs-site/word-count.ts");

const stringList = Type.Array(Type.String());
const reportSchema = Type.Object({
  ok: Type.Boolean(),
  reviewWords: Type.Number(),
  maxWords: Type.Number(),
  reviewPages: stringList,
  violations: stringList,
  exceptions: stringList,
  rows: Type.Array(
    Type.Object({
      path: Type.String(),
      aliases: stringList,
      proseWords: Type.Number(),
      codeWords: Type.Number(),
      totalWords: Type.Number(),
      lengthException: Type.Optional(Type.String()),
    }),
  ),
});

async function fixture(t: TestContext) {
  const directory = await temporaryDirectory(t, "enterprise-docs-length-");
  execFileSync("git", ["init"], { cwd: directory, stdio: "ignore" });
  return directory;
}

function runWordCount(directory: string, args: readonly string[] = []) {
  return spawnSync(process.execPath, [cli, "--root", directory, ...args], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
}

function readJson(result: SpawnSyncReturns<string>) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  // A successful report must be on stdout so it can be piped or redirected.
  return parseReport(result.stdout);
}

function readJsonOutput(result: SpawnSyncReturns<string>) {
  return parseReport(result.stdout || result.stderr);
}

function parseReport(output: string) {
  const report: unknown = JSON.parse(output);
  assert.ok(Check(reportSchema, report), "Expected a word-count report");
  return report;
}

function words(count: number) {
  return Array.from({ length: count }, (_, index) => `word${index}`).join(" ");
}

test("word-count CLI accepts Markdown at the 1500-word review threshold", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "README.md"), `# Title\n\n${words(1499)}\n`);

  const result = runWordCount(directory);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /No Markdown files are in the review-only range/);
  assert.match(result.stdout, /No Markdown files exceed the 2500-word hard limit/);
});

test("word-count CLI reports Markdown above the review threshold without failing", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "README.md"), `# Title\n\n${words(1500)}\n`);

  const result = runWordCount(directory);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /README\.md: 1501 words/);
  assert.match(result.stdout, /No Markdown files exceed the 2500-word hard limit/);
});

test("word-count CLI accepts Markdown at the hard limit while reporting review", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "README.md"), `# Title\n\n${words(2499)}\n`);

  const result = runWordCount(directory);

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /README\.md: 2500 words/);
  assert.match(result.stdout, /No Markdown files exceed the 2500-word hard limit/);
});

test("word-count CLI rejects Markdown above the hard limit", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "README.md"), `# Title\n\n${words(2500)}\n`);

  const result = runWordCount(directory);

  assert.notEqual(result.status, 0, "CLI accepted a hard-limit violation");
  assert.match(result.stderr, /README\.md: 2501 words/);
  assert.match(result.stderr, /exceeds the 2500-word hard limit/);
  assert.match(result.stderr, /No Markdown files are in the review-only range/);
});

test("word-count CLI JSON separates review pages from hard violations", async (t) => {
  const directory = await fixture(t);
  await writeFile(join(directory, "review.md"), `# Title\n\n${words(1500)}\n`);
  await writeFile(join(directory, "violation.md"), `# Title\n\n${words(2500)}\n`);

  const result = runWordCount(directory, ["--json"]);
  const json = readJsonOutput(result);

  assert.equal(result.status, 1);
  assert.equal(json.ok, false);
  assert.equal(json.reviewWords, 1500);
  assert.equal(json.maxWords, 2500);
  assert.deepEqual(json.reviewPages, ["review.md"]);
  assert.deepEqual(json.violations, ["violation.md"]);
});

test("word-count CLI excludes Markdown syntax, frontmatter, comments, and link destinations", async (t) => {
  const directory = await fixture(t);
  await writeFile(
    join(directory, "README.md"),
    `---
title: ${words(2000)}
---
# Heading

[Visible label][target] and **bold words** with \`inline code\`.

[target]: https://example.com/docs " ${words(2000)} "
<!-- ${words(2000)} -->
`,
  );

  const json = readJson(runWordCount(directory, ["--json"]));

  assert.ok(json.rows[0]);
  assert.equal(json.rows[0].path, "README.md");
  assert.equal(json.rows[0].proseWords, 9);
  assert.equal(json.rows[0].codeWords, 0);
  assert.equal(json.rows[0].totalWords, 9);
});

test("word-count CLI includes table text and fenced examples", async (t) => {
  const directory = await fixture(t);
  await writeFile(
    join(directory, "README.md"),
    `# Demo

| First | Second |
| --- | --- |
| alpha beta | gamma |

\`\`\`sh
curl example command
\`\`\`
`,
  );

  const json = readJson(runWordCount(directory, ["--json"]));

  assert.ok(json.rows[0]);
  assert.equal(json.rows[0].proseWords, 6);
  assert.equal(json.rows[0].codeWords, 3);
  assert.equal(json.rows[0].totalWords, 9);
});

test("word-count CLI checks tracked and nonignored Markdown once per real file", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "docs"), { recursive: true });
  await mkdir(join(directory, "dist"), { recursive: true });
  await writeFile(join(directory, ".gitignore"), "dist/\n");
  await writeFile(join(directory, "AGENTS.md"), "# Agents\n\nshared words\n");
  await symlink("AGENTS.md", join(directory, "CLAUDE.md"));
  await writeFile(join(directory, "docs/tracked.md"), "# Tracked\n");
  await writeFile(join(directory, "draft.md"), "# Draft\n");
  await writeFile(join(directory, "dist/ignored.md"), "# Ignored\n");
  execFileSync("git", ["add", ".gitignore", "AGENTS.md", "docs/tracked.md"], {
    cwd: directory,
    stdio: "ignore",
  });

  const json = readJson(runWordCount(directory, ["--json"]));
  const paths = json.rows.map((row) => row.path);
  const agents = json.rows.find((row) => row.path === "AGENTS.md");

  assert.deepEqual(paths, ["AGENTS.md", "docs/tracked.md", "draft.md"]);
  assert.ok(agents);
  assert.deepEqual(agents.aliases, ["CLAUDE.md"]);
  assert.equal(
    json.rows.some((row) => row.path === "dist/ignored.md"),
    false,
  );
});

test("word-count CLI reports the nolimit tag without exempting other pages", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "docs/reference/api"), { recursive: true });
  await writeFile(
    join(directory, "docs/reference/long-guide.md"),
    `---\ntags: [nolimit]\n---\n\n${words(3000)}`,
  );

  const exempt = readJson(runWordCount(directory, ["--json"]));
  assert.deepEqual(exempt.exceptions, ["docs/reference/long-guide.md"]);
  assert.deepEqual(exempt.violations, []);
  assert.deepEqual(exempt.reviewPages, []);
  assert.ok(exempt.rows[0]);
  assert.equal(exempt.rows[0].totalWords, 3000);
  assert.ok(exempt.rows[0].lengthException);
  assert.match(exempt.rows[0].lengthException, /nolimit tag/);
  const report = runWordCount(directory);
  assert.equal(report.status, 0, report.stderr || report.stdout);
  assert.match(report.stdout, /docs\/reference\/long-guide\.md: 3000 words/);
  assert.match(report.stdout, /approved length exception/i);

  // Formerly exempt filenames do not waive the limit without the tag.
  await writeFile(join(directory, "api.md"), words(2501));
  await writeFile(join(directory, "docs/reference/api.md"), words(2501));
  const rejected = runWordCount(directory, ["--json"]);
  assert.equal(rejected.status, 1);
  assert.deepEqual(readJsonOutput(rejected).violations, ["api.md", "docs/reference/api.md"]);
});

test("word-count CLI exempts root and nested AGENTS.md files and their aliases", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "nested"));
  await writeFile(join(directory, "AGENTS.md"), words(3000));
  await writeFile(join(directory, "nested/AGENTS.md"), words(1600));
  // This alias sorts first, so reporting must recover the instruction file's name.
  await symlink("AGENTS.md", join(directory, "nested/AAA.md"));
  await symlink("AGENTS.md", join(directory, "CLAUDE.md"));

  const json = readJson(runWordCount(directory, ["--json"]));
  assert.deepEqual(json.exceptions, ["AGENTS.md", "nested/AGENTS.md"]);
  assert.deepEqual(json.violations, []);
  assert.deepEqual(json.reviewPages, []);
  assert.deepEqual(
    json.rows.map(({ path, totalWords, aliases }) => ({ path, totalWords, aliases })),
    [
      { path: "AGENTS.md", totalWords: 3000, aliases: ["CLAUDE.md"] },
      { path: "nested/AGENTS.md", totalWords: 1600, aliases: ["nested/AAA.md"] },
    ],
  );
  const report = runWordCount(directory);
  assert.equal(report.status, 0, report.stderr || report.stdout);
  assert.match(report.stdout, /AGENTS\.md: 3000 words \(approved length exception/);
});

test("word-count CLI rejects ordinary documents despite AGENTS.md aliases or similar names", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "docs"));
  await writeFile(join(directory, "guide.md"), words(2501));
  await symlink("guide.md", join(directory, "AGENTS.md"));
  await writeFile(join(directory, "docs/agents.md"), words(2501));
  await writeFile(join(directory, "AGENTS-extra.md"), words(2501));

  const result = runWordCount(directory, ["--json"]);
  assert.equal(result.status, 1);
  const json = readJsonOutput(result);
  assert.deepEqual(json.exceptions, []);
  assert.equal(json.violations.length, 3);
  assert.ok(json.violations.includes("docs/agents.md"));
  assert.ok(json.violations.includes("AGENTS-extra.md"));
  assert.ok(json.rows.some((row) => [row.path, ...row.aliases].includes("guide.md")));
});

test("word-count CLI does not exempt another file through an API path symlink", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "docs/reference"), { recursive: true });
  await writeFile(join(directory, "guide.md"), words(2501));
  await symlink("../../guide.md", join(directory, "docs/reference/api.md"));

  const result = runWordCount(directory, ["--json"]);
  assert.equal(result.status, 1);
  const json = readJsonOutput(result);
  assert.deepEqual(json.exceptions, []);
  assert.equal(json.violations.length, 1);
});

test("word-count CLI names the canonical tagged page when it has an alias", async (t) => {
  const directory = await fixture(t);
  await mkdir(join(directory, "docs/reference"), { recursive: true });
  await writeFile(
    join(directory, "docs/reference/long-guide.md"),
    `---\ntags: [nolimit]\n---\n\n${words(3000)}`,
  );
  await symlink("docs/reference/long-guide.md", join(directory, "api.md"));

  const json = readJson(runWordCount(directory, ["--json"]));
  assert.deepEqual(json.exceptions, ["docs/reference/long-guide.md"]);
  assert.equal(json.rows.length, 1);
  assert.ok(json.rows[0]);
  assert.equal(json.rows[0].path, "docs/reference/long-guide.md");
  assert.deepEqual(json.rows[0].aliases, ["api.md"]);
});

test("word-count CLI rejects --root without a path", () => {
  const result = spawnSync(process.execPath, [cli, "--root"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "--root requires a path");
});

test("word counter preserves custom parsers and rejects malformed parsers at the boundary", () => {
  const source = "```\nalpha beta\n```\n";
  const parser = createDocsParser().disable("fence");
  const counts = countMarkdownWords(source, { markdown: parser });
  assert.deepEqual([counts.proseWords, counts.codeWords], [2, 0]);

  const rendered: string[] = [];
  let link: string | undefined;
  const renderer = createDocsParser().renderer;
  const renderText = renderer.rules.text;
  assert.ok(renderText);
  let parsedEnv: unknown;
  const forwardingParser = {
    renderer: parser.renderer,
    options: parser.options,
    utils: parser.utils,
    parse(text: string, env: Parameters<typeof parser.parse>[1]) {
      assert.equal(this, forwardingParser);
      parsedEnv = env;
      // Rendering must use the facilities supplied during parsing.
      this.renderer = renderer;
      this.options = { ...parser.options };
      this.utils = {
        ...parser.utils,
        unescapeAll(href: string) {
          link = href;
          return parser.utils.unescapeAll(href);
        },
      };
      return parser.parse(text, env);
    },
  };
  renderer.rules.text = (tokens, index, options, env, self) => {
    assert.equal(env, parsedEnv);
    assert.equal(options, forwardingParser.options);
    assert.equal(self, renderer);
    const token = tokens[index];
    assert.ok(token);
    rendered.push(token.content);
    return renderText(tokens, index, options, env, self);
  };
  countMarkdownWords('three more words\n\n<Card href="/guide" />', { markdown: forwardingParser });
  assert.equal(link, "/guide");
  assert.ok(rendered.includes("three more words"), "the live supplied renderer must process text");

  for (const markdown of [undefined, null]) {
    assert.equal(countMarkdownWords(source, { markdown }).codeWords, 2);
  }
  for (const markdown of [{}, { parse: true }, false, 1, "text"]) {
    assert.throws(() => countMarkdownWords(source, { markdown }), {
      name: "TypeError",
      message: "Unsupported docs parser contract: expected object with callable parse",
    });
  }
});

test("word counter excludes parsed comments and preserves visible text and code", () => {
  const cases = [
    ["a<!-- hidden -->b", 1, 0],
    ["one<!-- hidden --><!-- also hidden -->two three", 2, 0],
    ["```html\n<!<!-- cut -->-- hidden -->visible\n```\n", 0, 3],
    ["<!<!-- cut -->-- hidden -->visible", 2, 0],
    ["<!<!-- a -->-<!-- b -->- hidden words", 2, 0],
    ["<!<!-- cut -->-- hidden words", 2, 0],
    ["before <sp<!-- gap -->an> after", 3, 0],
    ["<div>before <sp<!-- gap -->an> after</div>", 3, 0],
    ["# before<!-- private -->after", 1, 0],
    ["    <!-- indented example -->", 0, 2],
    ["![before<!-- private -->after](image.png)", 1, 0],
    ["one <!-- hidden -->two three", 3, 0],
    ["before <!-- still visible", 3, 0],
    ["`<!-- inline example -->`\n\n~~~txt\n<!-- fenced example -->\n~~~", 2, 2],
    ["<div>one&amp;nbsp;two</div>", 1, 0],
    ["`one&#32;two`", 1, 0],
    ["~~~html\none&nbsp;two\n~~~", 0, 1],
    ['![a**b**<!-- cut -->[c](dest "hidden title")![d](nested)](image.png)', 1, 0],
    ["![one\ntwo](image.png)", 2, 0],
    ["![a`<!-- shown literal -->`b](image.png)", 4, 0],
  ] as const;
  for (const [source, prose, code] of cases) {
    const counts = countMarkdownWords(source);
    assert.deepEqual([counts.proseWords, counts.codeWords], [prose, code], source);
  }
  const headings = countMarkdownWords(
    "# before<!-- private -->after\n\n## `<!-- literal -->` title",
  );
  assert.equal(headings.sections[1]?.heading, "beforeafter");
  assert.equal(headings.sections[2]?.heading, "`<!-- literal -->` title");
});

test("word counter resolves only intact snippet directives", async (t) => {
  const directory = await temporaryDirectory(t, "enterprise-docs-snippet-counts-");
  const page = join(directory, "README.md");
  const attributes = 'file="absent.txt" lang="txt"';
  const count = () => checkMarkdownWordCounts({ root: directory, files: ["README.md"] });
  await writeFile(page, `before <Sni<!-- gap -->ppet ${attributes} /> after\n`);
  assert.equal(count().rows[0]?.proseWords, 5);

  await writeFile(page, `before <Snippet ${attributes} /> after\n`);
  assert.throws(count, /Missing or out-of-scope code snippet .*absent\.txt/);
});

test("word counter enforces the limit on visible HTML and image descriptions", async (t) => {
  const directory = await temporaryDirectory(t, "enterprise-docs-decoded-counts-");
  for (const [tail, total] of [
    ["<div>one&#32;two</div>", 2501],
    ["![one&nbsp;two](image.png)", 2501],
    ["![alpha <abc>](x)", 2501],
    ["![one<span>two](img)", 2500],
    ["![a![b&#32;c](nested)d](image.png)", 2500],
  ] as const) {
    await writeFile(join(directory, "README.md"), `${words(2499)}\n\n${tail}`);
    const result = checkMarkdownWordCounts({ root: directory, files: ["README.md"] });
    assert.equal(result.rows[0]?.totalWords, total, tail);
    assert.equal(result.ok, total === 2500, tail);
    assert.deepEqual(
      result.violations.map((row) => row.path),
      total === 2500 ? [] : ["README.md"],
      tail,
    );
  }
});
