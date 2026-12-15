import assert from "node:assert/strict";
import type { RequestListener } from "node:http";
import https from "node:https";
import test, { type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fetchGithubMarketplace } from "../../apps/controller/src/drivers/plugin/github-marketplace.ts";
import {
  inspectPluginPackage,
  listPluginMarketplaceEntries,
} from "../../apps/controller/src/drivers/plugin/import-package.ts";
import { createPluginMarketplace } from "../../apps/controller/src/plugin-marketplace.ts";
import { PluginPackageInspectionError } from "../../packages/contracts/src/index.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { selfSigned } from "../helpers/certificates.ts";
import { pluginArchive } from "../helpers/imported-plugin-package.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const repositoryUrl = "https://github.com/example/catalog";
const commit = "1a".repeat(20);

test("GitHub marketplace rejects ambiguous destinations and pins before connecting", async (t) => {
  const connection = t.mock.method(https.Agent.prototype, "createConnection", () => {
    throw new Error("unexpected connection");
  });
  for (const input of [
    { repositoryUrl: "http://github.com/example/catalog" },
    { repositoryUrl: "https://github.com.example.test/example/catalog" },
    { repositoryUrl: "https://github.com:443/example/catalog" },
    {
      repositoryUrl: syntheticCredentialUrl({
        username: "fixture",
        password: "fixture",
        host: "github.com",
        pathname: "/example/catalog",
      }),
    },
    { repositoryUrl: repositoryUrl + "?ref=master" },
    { repositoryUrl: repositoryUrl + "/tree/../../different" },
    { repositoryUrl: repositoryUrl + "/tree/%2e%2e/other" },
    { repositoryUrl: repositoryUrl + "/tree/main/%2e%2e/other" },
    { repositoryUrl: repositoryUrl + "/tree/" + commit + "/plugin", commit: "2b".repeat(20) },
    { repositoryUrl: repositoryUrl + "/blob/main/README.md" },
    { repositoryUrl: repositoryUrl + "/tree/main", ref: "other" },
    { repositoryUrl: repositoryUrl + "/tree/" + commit, commit: "2b".repeat(20) },
    { repositoryUrl, ref: "bad#ref" },
    { repositoryUrl, commit: "main" },
  ]) {
    await assert.rejects(fetchGithubMarketplace(input), PluginPackageInspectionError);
  }
  assert.equal(connection.mock.callCount(), 0);
});

async function github(t: TestContext) {
  const directory = await temporaryDirectory(t, "oce-github-marketplace-");
  const { key, cert } = await selfSigned(directory, {
    commonName: "codeload.github.com",
    subjectAltName: "DNS:codeload.github.com",
  });
  const requests: string[] = [];
  let reply: RequestListener;
  const server = https.createServer({ key, cert }, (request, response) => {
    assert.equal(request.method, "GET");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers.cookie, undefined);
    requests.push(`${request.headers.host}${request.url}`);
    reply(request, response);
  });
  const port = await listen(t, server);
  // Route the real TLS requests to a local provider, retaining hostname verification.
  const connect = https.Agent.prototype.createConnection;
  const loopback: typeof connect = function (this: https.Agent, options, callback) {
    const name = options.host;
    assert.equal(name, "codeload.github.com");
    assert.equal(options.port, 443);
    assert.notEqual(options.rejectUnauthorized, false);
    return connect.call(
      this,
      { ...options, host: "127.0.0.1", port, servername: name, ca: cert },
      callback,
    );
  };
  t.mock.method(https.Agent.prototype, "createConnection", loopback);
  return {
    requests,
    respond(handler: RequestListener) {
      reply = handler;
    },
  };
}

const codeload = "codeload.github.com/example/catalog/tar.gz/";
const manifest = JSON.stringify({ name: "reviewed", description: "Read a known marker." });
const skill =
  "---\nname: import-probe\ndescription: Read a known marker.\n---\nRead the companion file.";
const rootFiles = [
  [".codex-plugin/plugin.json", manifest],
  ["skills/import-probe/SKILL.md", skill],
] as const;

async function gitArchive(
  files: Parameters<typeof pluginArchive>[0],
  wrapper = "catalog-HEAD",
  sha = commit,
) {
  const tar = Buffer.from(
    await pluginArchive([
      ["pax_global_header", "52 comment=" + sha + "\n"],
      [wrapper + "/", "", { type: "directory" }],
      ...files.map(
        ([name, bytes, options]) => [wrapper + "/" + name, bytes, options ?? {}] as const,
      ),
    ]),
    "base64",
  );
  // Git emits a global PAX header. The fixture packer only writes regular entries.
  tar.write("g", 156);
  tar.fill(0x20, 148, 156);
  const sum = tar.subarray(0, 512).reduce((a, b) => a + b, 0);
  tar.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return gzipSync(tar);
}

test("GitHub marketplace resolves once and verifies the archive on anonymous pinned reads", async (t) => {
  const { respond, requests } = await github(t);
  const source = await gitArchive(rootFiles);
  respond((_req, res) => res.end(source));
  const listing = await fetchGithubMarketplace({
    repositoryUrl: repositoryUrl + "/",
    listOnly: true,
  });
  assert.deepEqual(await listPluginMarketplaceEntries(await listing.archive(), "github"), {
    entries: [],
    standalone: true,
  });
  assert.deepEqual(requests.splice(0), [codeload + "HEAD"]);
  for (const [url, ref, expected] of [
    [repositoryUrl + ".git", undefined, "HEAD"],
    [repositoryUrl, "v1.2.0", "v1.2.0"],
    [repositoryUrl + "/tree/feature/catalog", undefined, "feature%2Fcatalog"],
    [repositoryUrl + "/tree/feature/catalog", "feature/catalog", "feature%2Fcatalog"],
  ] as const) {
    const preview = await fetchGithubMarketplace({ repositoryUrl: url, ...(ref && { ref }) });
    assert.deepEqual(requests.splice(0), [codeload + expected]);
    assert.equal(preview.commit, commit);
    if (url.includes("/tree/")) {
      assert.equal(preview.repositoryUrl, repositoryUrl + "/tree/" + commit);
    }
    assert.equal(
      (await inspectPluginPackage(await preview.archive())).skills[0]?.name,
      "import-probe",
    );
  }
  const pinned = { repositoryUrl: repositoryUrl + "/tree/main", commit };
  const preview = await fetchGithubMarketplace(pinned);
  const original = await preview.archive();
  const reordered = await gitArchive([...rootFiles].reverse(), "catalog-" + commit);
  respond((_req, res) => res.end(reordered));
  assert.deepEqual(await (await fetchGithubMarketplace(pinned)).archive(), original);
  assert.deepEqual(requests.splice(0), [codeload + commit, codeload + commit]);
  const wrong = await gitArchive(rootFiles, "catalog-other", "a".repeat(40));
  respond((_req, res) => res.end(wrong));
  await assert.rejects(fetchGithubMarketplace(pinned), /mismatched commit SHA/);
  const noPin = gzipSync(Buffer.from(await pluginArchive(rootFiles), "base64"));
  respond((_req, res) => res.end(noPin));
  await assert.rejects(
    fetchGithubMarketplace({ repositoryUrl }),
    /missing or mismatched commit SHA/,
  );
  const nested = await gitArchive([["nested/.codex-plugin/plugin.json", manifest]]);
  respond((_req, res) => res.end(nested));
  const nestedList = await fetchGithubMarketplace({ repositoryUrl, listOnly: true });
  await assert.rejects(
    listPluginMarketplaceEntries(await nestedList.archive(), "github"),
    PluginPackageInspectionError,
  );
  // A branch containing '/' can also have a directory below it. The ref field
  // identifies the boundary without probing every possible prefix.
  const folder = await createPluginMarketplace().list({
    repositoryUrl: repositoryUrl + "/tree/release/v2/nested",
    ref: "release/v2",
  });
  assert.equal(folder.standalone, true);
  assert.ok("repositoryUrl" in folder);
  assert.equal(folder.repositoryUrl, repositoryUrl + "/tree/" + commit + "/nested");
  await assert.rejects(
    fetchGithubMarketplace({ repositoryUrl: repositoryUrl + "/tree/" + commit + "/absent" }),
    /directory is missing/,
  );
});

test("GitHub selection keeps complete local packages and excludes oversized siblings", async (t) => {
  const { respond, requests } = await github(t);
  const marketplaceEntry = "reviewed";
  const index = JSON.stringify({
    plugins: [
      { name: marketplaceEntry, source: { source: "local", path: "./plugins/reviewed" } },
      { name: "oversized", source: { source: "local", path: "./plugins/reviewed-other" } },
      { name: "remote", source: { source: "url", url: "https://example.test/plugin" } },
    ],
  });
  const archive = await gitArchive([
    [".agents/plugins/marketplace.json", index],
    ["plugins/reviewed/.codex-plugin/plugin.json", manifest],
    ["plugins/reviewed/skills/import-probe/SKILL.md", skill],
    ["plugins/reviewed/skills/import-probe/references/.marker.txt", "olá"],
    ["plugins/reviewed-other/large.bin", Buffer.alloc(17 * 1024 * 1024)],
  ]);
  respond((_req, res) => res.end(archive));
  const listing = await fetchGithubMarketplace({ repositoryUrl, listOnly: true });
  const { entries } = await listPluginMarketplaceEntries(await listing.archive(), "github");
  assert.deepEqual(
    entries.map(({ name, available }) => [name, available]),
    [
      ["reviewed", true],
      ["oversized", false],
      ["remote", false],
    ],
  );
  const preview = await fetchGithubMarketplace({
    repositoryUrl,
    commit: listing.commit,
    marketplaceEntries: [marketplaceEntry],
  });
  const selected = await preview.archive(marketplaceEntry);
  const inspected = await inspectPluginPackage(selected, marketplaceEntry);
  assert.equal(
    inspected.skills[0]?.files.find((file) => file.path === "references/.marker.txt")
      ?.contentBase64,
    Buffer.from("olá").toString("base64"),
  );
  assert.deepEqual(requests.splice(0), [codeload + "HEAD", codeload + commit]);
  const { archive: resolve } = await fetchGithubMarketplace({
    repositoryUrl,
    commit,
    marketplaceEntries: [marketplaceEntry, "oversized", "remote", "missing"],
  });
  await assert.rejects(resolve("oversized"), /file size limit/);
  await assert.rejects(resolve("remote"), /separate package/);
  await assert.rejects(resolve("missing"), /missing or ambiguous/);
  assert.deepEqual(await resolve(marketplaceEntry), selected);
  assert.deepEqual(requests.splice(0), [codeload + commit]);
  await assert.rejects(fetchGithubMarketplace({ repositoryUrl, commit }), /file size limit/);
});

test("GitHub selection replays a pinned snapshot for Claude skills before the index", async (t) => {
  const { respond, requests } = await github(t);
  const marketplaceEntry = "reviewed";
  const index = JSON.stringify({
    plugins: [
      { name: marketplaceEntry, source: "./early" },
      { name: "alias", source: "./early" },
    ],
  });
  const files = [
    ["early/", "", { type: "directory" }],
    ["early/skills/import-probe/SKILL.md", skill],
    ["early/skills/import-probe/references/pre.txt", "retained"],
    ["marketplace.json", index],
  ] as const;
  const archive = await gitArchive(files);
  respond((_req, res) => res.end(archive));
  const listing = await fetchGithubMarketplace({ repositoryUrl, listOnly: true });
  assert.equal(
    (await listPluginMarketplaceEntries(await listing.archive(), "github")).entries[0]?.available,
    true,
  );
  const preview = await fetchGithubMarketplace({
    repositoryUrl,
    marketplaceEntries: [marketplaceEntry],
  });
  assert.deepEqual(requests.splice(0), [codeload + "HEAD", codeload + "HEAD", codeload + commit]);
  const selected = await preview.archive(marketplaceEntry);
  const inspected = await inspectPluginPackage(selected, marketplaceEntry);
  assert.equal(inspected.skills[0]?.files.length, 2);
  const { archive: read } = await fetchGithubMarketplace({
    repositoryUrl,
    commit,
    marketplaceEntries: [marketplaceEntry, "alias"],
  });
  assert.deepEqual(await read("alias"), selected);
  assert.deepEqual(await read(marketplaceEntry), selected);
  assert.deepEqual(requests.splice(0), [codeload + commit, codeload + commit]);
  const link = await gitArchive([
    ...files,
    ["early/linked", "", { type: "symlink", linkname: "../evil" }],
  ]);
  respond((_req, res) => res.end(link));
  await assert.rejects(
    fetchGithubMarketplace({ repositoryUrl, marketplaceEntries: [marketplaceEntry] }),
    /link or a special file/,
  );
});

test("GitHub marketplace refuses redirects, read limits and cancelled requests", async (t) => {
  const { respond, requests } = await github(t);
  const pinned = { repositoryUrl, commit };
  respond((_request, response) =>
    response.writeHead(302, { location: "https://example.test/leak" }).end(),
  );
  await assert.rejects(fetchGithubMarketplace({ repositoryUrl }), /could not serve/);
  await assert.rejects(fetchGithubMarketplace(pinned), /could not serve/);
  assert.deepEqual(requests, [codeload + "HEAD", codeload + commit]);
  respond((_request, response) => response.writeHead(429).end("private provider details"));
  await assert.rejects(fetchGithubMarketplace(pinned), /rate limited anonymous reads/);
  respond((_request, response) =>
    response.writeHead(200, { "content-length": 64 * 1024 * 1024 + 1 }).end(),
  );
  await assert.rejects(fetchGithubMarketplace(pinned), /64 MiB download limit/);
  const abort = new AbortController();
  respond((_request, response) => {
    response.write("partial archive");
    abort.abort();
  });
  await assert.rejects(fetchGithubMarketplace(pinned, abort.signal), /cancelled or timed out/);
});

test("GitHub marketplace file links select only the linked index and require it to exist", async (t) => {
  const { respond, requests } = await github(t);
  const codexIndex = JSON.stringify({
    plugins: [
      { name: "shared", source: { source: "local", path: "./plugins/codex-shared" } },
      { name: "codex-only", source: { source: "local", path: "./plugins/codex-only" } },
    ],
  });
  const claudeIndex = JSON.stringify({
    plugins: [
      { name: "shared", source: "./" },
      { name: "claude-only", source: "./plugins/claude-only" },
    ],
  });
  const rootIndex = JSON.stringify({
    plugins: [{ name: "root-only", source: "./a-early" }],
  });
  const dualArchive = await gitArchive([
    ["a-early/", "", { type: "directory" }],
    ["a-early/skills/early-skill/SKILL.md", "Early skill before root marketplace.json."],
    [".agents/plugins/marketplace.json", codexIndex],
    [".claude-plugin/marketplace.json", claudeIndex],
    ["marketplace.json", rootIndex],
    [".claude-plugin/plugin.json", JSON.stringify({ name: "shared", description: "Claude root." })],
    ["skills/claude-root/SKILL.md", "Read the Claude root skill."],
    [
      "plugins/codex-shared/.codex-plugin/plugin.json",
      JSON.stringify({ name: "shared", description: "Codex shared." }),
    ],
    ["plugins/codex-shared/skills/codex-skill/SKILL.md", skill],
    ["plugins/codex-only/.codex-plugin/plugin.json", JSON.stringify({ name: "codex-only" })],
    ["plugins/codex-only/skills/only/SKILL.md", skill],
    ["plugins/claude-only/.claude-plugin/plugin.json", JSON.stringify({ name: "claude-only" })],
    ["plugins/claude-only/skills/only/SKILL.md", "Claude-only skill."],
  ]);
  respond((_req, res) => res.end(dualArchive));

  // Without a file link, coexisting marketplace indexes remain ambiguous.
  await assert.rejects(
    fetchGithubMarketplace({ repositoryUrl, listOnly: true }),
    /one marketplace index/,
  );
  requests.splice(0);

  // Linking the Codex index lists, previews and publishes only its entries.
  const codexUrl = repositoryUrl + "/blob/main/.agents/plugins/marketplace.json";
  const codexList = await fetchGithubMarketplace({ repositoryUrl: codexUrl, listOnly: true });
  assert.deepEqual(requests.splice(0), [codeload + "main"]);
  assert.deepEqual(
    (await listPluginMarketplaceEntries(await codexList.archive(), "github")).entries.map(
      ({ name, available }) => [name, available],
    ),
    [
      ["shared", true],
      ["codex-only", true],
    ],
  );
  const codexPreview = await fetchGithubMarketplace({
    repositoryUrl: codexUrl,
    commit: codexList.commit,
    marketplaceEntries: ["shared"],
  });
  assert.deepEqual(requests.splice(0), [codeload + commit]);
  const selected = await codexPreview.archive("shared");
  const codexInspected = await inspectPluginPackage(selected, "shared");
  assert.equal(codexInspected.format, "codex");
  assert.deepEqual(
    codexInspected.skills.map(({ name }) => name),
    ["import-probe"],
  );
  const { archive: resolve } = await fetchGithubMarketplace({
    repositoryUrl: codexUrl,
    commit,
    marketplaceEntries: ["shared", "codex-only"],
  });
  assert.deepEqual(await resolve("shared"), selected);
  const other = await inspectPluginPackage(await resolve("codex-only"), "codex-only");
  assert.equal(other.name, "codex-only");
  assert.deepEqual(requests.splice(0), [codeload + commit]);

  // Linking the Claude index selects its root entry without leaking sibling marketplace indexes.
  const claudeUrl = repositoryUrl + "/blob/release/v2/.claude-plugin/marketplace.json";
  const claudeList = await fetchGithubMarketplace({ repositoryUrl: claudeUrl, listOnly: true });
  assert.deepEqual(requests.splice(0), [codeload + "release%2Fv2"]);
  assert.deepEqual(
    (await listPluginMarketplaceEntries(await claudeList.archive(), "github")).entries.map(
      ({ name, available }) => [name, available],
    ),
    [
      ["shared", true],
      ["claude-only", true],
    ],
  );
  const claudePreview = await fetchGithubMarketplace({
    repositoryUrl: claudeUrl,
    commit: claudeList.commit,
    marketplaceEntries: ["shared"],
  });
  const claudeInspected = await inspectPluginPackage(
    await claudePreview.archive("shared"),
    "shared",
  );
  assert.equal(claudeInspected.format, "claude");
  assert.deepEqual(
    claudeInspected.skills.map(({ name }) => name),
    ["claude-root"],
  );
  requests.splice(0);

  // Linking root marketplace.json honors that exact file even when .claude-plugin/marketplace.json exists,
  // including replaying when the package sorts before marketplace.json.
  const rootUrl = repositoryUrl + "/blob/main/marketplace.json";
  const rootPreview = await fetchGithubMarketplace({
    repositoryUrl: rootUrl,
    commit,
    marketplaceEntries: ["root-only"],
  });
  assert.deepEqual(requests.splice(0), [codeload + commit, codeload + commit]);
  const rootInspected = await inspectPluginPackage(
    await rootPreview.archive("root-only"),
    "root-only",
  );
  assert.equal(rootInspected.format, "claude");
  assert.deepEqual(
    rootInspected.skills.map(({ name }) => name),
    ["early-skill"],
  );

  // Linking a missing marketplace index fails even when another supported index exists.
  const codexOnlyArchive = await gitArchive([
    [".agents/plugins/marketplace.json", codexIndex],
    ["plugins/codex-shared/.codex-plugin/plugin.json", JSON.stringify({ name: "shared" })],
    ["plugins/codex-shared/skills/codex-skill/SKILL.md", skill],
  ]);
  respond((_req, res) => res.end(codexOnlyArchive));
  for (const input of [
    { repositoryUrl: claudeUrl, listOnly: true },
    { repositoryUrl: claudeUrl, commit, marketplaceEntries: ["shared"] },
  ]) {
    await assert.rejects(fetchGithubMarketplace(input), /linked marketplace index is missing/);
  }
});
