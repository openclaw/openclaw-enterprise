import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Review actual stock backups in a separate home so a collision or custom
// workspace never changes the settings and Source fixtures.
// Check cleanup after the command (or an entire group with concurrent checks)
// settles, on success and refusal. Never enumerate private names in diagnostics.
async function withImportScratch(cwd, visit) {
  const scratch = await mkdtemp(join(cwd, "import-scratch-"));
  try {
    return await visit(basename(scratch));
  } finally {
    try {
      assert.equal((await readdir(scratch)).length, 0, "private import staging was not cleaned up");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

export async function verifyGatewayWorkspace({ occ, root, verifierPath, inventory }) {
  const before = await inventory();
  const home = await mkdtemp(join(root, "review-home-"));
  const workspace = join(home, ".openclaw", "workspace");
  const source = { cwd: home, env: { PATH: verifierPath, HOME: home, OPENCLAW_HOME: home } };
  const core = (...args) => execute("openclaw", args, source);
  await core("setup", "--baseline");
  const marker = randomUUID();
  const nested = "docs/Release notes/Phase 2.md";
  const document = `# Progress: café\n\n- **Phase 2**: ${marker}\n`;
  const measurements = "12\n19\n27\n";
  const instruction = `Private startup note: ${randomUUID()}\n`;
  const markup = `<p>Meeting minutes: ${randomUUID()}</p>\n`;
  const hidden = `.private-${randomUUID()}`;
  await mkdir(join(workspace, "docs", "Release notes"), { recursive: true });
  await writeFile(join(workspace, nested), document);
  await writeFile(join(workspace, "docs", "measurements.txt"), measurements);
  await writeFile(join(workspace, "AGENTS.md"), instruction);
  await writeFile(join(workspace, "HEARTBEAT.md"), marker);
  await writeFile(join(workspace, hidden), marker);
  await writeFile(join(workspace, "docs", `.${marker}.md`), marker);
  // Private inventory names are metadata. The file contents remain private.
  const reviewable = ["Private cloud setup.md", `${randomUUID()}.md`];
  for (const name of reviewable) {
    await writeFile(join(workspace, "docs", name), document);
  }
  await writeFile(join(workspace, "docs", "overview.md"), markup);
  await writeFile(join(workspace, "docs", "Release notes", "USER.md"), marker);
  await writeFile(join(workspace, "docs", "runnable.txt"), marker, { mode: 0o700 });
  const capture = async (name) => {
    const archive = join(root, name + ".tar.gz");
    await core("backup", "create", "--verify", "--output", archive);
    return archive;
  };
  const review = (file, output = "json") =>
    withImportScratch(home, (TMPDIR) =>
      execute(occ, ["agent", "import", "--review-workspace", "--archive", file, "-o", output], {
        cwd: home,
        // The operator has not selected a destination or obtained an OCC key.
        env: { PATH: verifierPath, HOME: home, TMPDIR },
      }),
    );
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const checkPrivateOutput = (text) => {
    for (const privateValue of [
      home,
      root,
      hidden,
      "HEARTBEAT.md",
      marker,
      digest(marker),
      "docs/overview.md",
      "Release notes/USER.md",
      "runnable.txt",
      measurements.trim(),
      markup.trim(),
      digest(markup),
      document.trim(),
      instruction.trim(),
    ]) {
      assert.ok(!text.includes(privateValue), "workspace review disclosed a private value");
    }
  };
  const archive = await capture("review");
  const reviewed = await review(archive);
  assert.equal(reviewed.stderr, "");
  checkPrivateOutput(reviewed.stdout);
  const report = JSON.parse(reviewed.stdout);
  assert.equal(report.imported, false);
  assert.ok(report.omittedFiles >= 6);
  assert.deepEqual(
    report.files.find((f) => f.path === "docs/measurements.txt"),
    {
      path: "docs/measurements.txt",
      bytes: Buffer.byteLength(measurements),
      sha256: digest(measurements),
      proposedDestination: "imported/measurements.txt",
      disposition: "document-not-selected",
    },
  );
  for (const name of reviewable) {
    const row = report.files.find((f) => f.path === `docs/${name}`);
    assert.equal(row?.proposedDestination, `imported/${name}`);
    assert.equal(row.disposition, "document-not-selected");
    assert.equal(row.sha256, digest(document));
  }
  assert.deepEqual(
    report.files.find((f) => f.path === nested),
    {
      path: nested,
      bytes: Buffer.byteLength(document),
      sha256: digest(document),
      proposedDestination: "imported/Release notes/Phase 2.md",
      disposition: "document-not-selected",
    },
  );
  assert.deepEqual(
    report.files.find((f) => f.path === "AGENTS.md"),
    {
      path: "AGENTS.md",
      bytes: Buffer.byteLength(instruction),
      sha256: digest(instruction),
      disposition: "bootstrap-omitted",
    },
  );
  const table = await review(archive, "table");
  assert.equal(table.stderr, "");
  checkPrivateOutput(table.stdout);
  assert.ok(
    table.stdout.includes("imported/Release notes/Phase 2.md") &&
      table.stdout.includes(digest(document)),
  );
  assert.ok(
    table.stdout.includes("bootstrap-omitted") && table.stdout.includes(digest(instruction)),
  );
  assert.deepEqual(await inventory(), before);

  // A directory with a document suffix counts as an entry, not as a file
  // or a collision. Adding it alone must leave the inventory unchanged.
  await mkdir(join(workspace, "docs", "Private notes.md"));
  const withDirectory = await review(await capture("document-directory"));
  assert.equal(withDirectory.stderr, "");
  checkPrivateOutput(withDirectory.stdout);
  assert.deepEqual(JSON.parse(withDirectory.stdout), report);

  // Documents with the same relative path in the two roots must not overwrite
  // each other. A separately configured workspace must not be mistaken for main.
  const refused = (pattern) => (error) => {
    assert.equal(error.stdout, "");
    checkPrivateOutput(error.stderr);
    assert.match(error.stderr, pattern);
    return true;
  };
  // Settings preview can use archived includes, but review must establish
  // workspace ownership from one authored config without resolving any.
  const config = JSON.parse((await core("config", "file", "--json")).stdout).path;
  const original = await readFile(config, "utf8");
  const fragment = join(home, ".openclaw", "review-preferences.json");
  await writeFile(fragment, JSON.stringify({}), { mode: 0o600, flag: "wx" });
  try {
    await writeFile(
      config,
      JSON.stringify({ ...JSON.parse(original), $include: "review-preferences.json" }),
    );
    await core("config", "validate");
    await assert.rejects(
      review(await capture("includes")),
      refused(/without includes|unambiguous full backup/u),
    );
  } finally {
    await writeFile(config, original);
    await rm(fragment, { force: true });
  }
  await mkdir(join(workspace, "memory", "Release notes"), { recursive: true });
  await writeFile(join(workspace, "memory", "Release notes", "Phase 2.md"), "Meeting notes\n");
  await assert.rejects(review(await capture("collision")), refused(/conflicting archive paths/u));
  const alternate = join(root, "alternate-workspace");
  await mkdir(alternate);
  await core("config", "set", "agents.entries.main.workspace", alternate);
  await assert.rejects(review(await capture("custom")), refused(/default main Agent/u));
  assert.deepEqual(await inventory(), before);
}
