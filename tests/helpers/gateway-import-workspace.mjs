import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { verifyStockWorkspaceConformance } from "./gateway-import-workspace-conformance.mjs";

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

// Compare a second stock capture with the known implicit-main inventory. Each
// comparison is ordinary text; only its metadata may enter the report.
async function verifyWorkspaceComparisons(workspace, baseline, captureAndReview) {
  const marker = randomUUID();
  const limits = `Latency must stay < 20 ms. Throughput > 5 per second. ${marker}\n`;
  const bounds = `Bounds: 1<=n<12, 30>n>=2. Compare actual<target. ${marker}\n`;
  const instruction = `Startup note: ${marker}\n`;
  const excluded = [
    ["docs/tag.txt", `A <note class="summary"> follows. ${marker}`],
    ["docs/comment.md", `<!-- ${marker} -->`],
    ["docs/contact.txt", `Contact <7@example.test>. ${marker}`],
    ["docs/fence.md", `~~~text\n${marker}\n~~~`],
    ["docs/.hidden.txt", marker],
    ["docs/executable.txt", marker, { mode: 0o700 }],
  ];
  await mkdir(join(workspace, "memory"), { recursive: true });
  await writeFile(join(workspace, "docs/limits.txt"), limits);
  await writeFile(join(workspace, "memory/bounds.md"), bounds);
  await writeFile(join(workspace, "AGENTS.md"), instruction);
  for (const [name, content, options] of excluded) {
    await writeFile(join(workspace, name), content, options);
  }
  const { stdout, stderr } = await captureAndReview();
  assert.ok(stderr === "" && !stdout.includes(marker), "workspace review disclosed file contents");
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error("workspace comparison review returned invalid JSON");
  }
  const metadata = (path, body, disposition) => ({
    path,
    bytes: Buffer.byteLength(body),
    sha256: createHash("sha256").update(body).digest("hex"),
    disposition,
  });
  const bootstrap = metadata("AGENTS.md", instruction, "bootstrap-omitted");
  const omittedFiles = baseline.omittedFiles + excluded.length;
  const unchanged = [bootstrap, ...baseline.files];
  // Give the known parent regression its own diagnosis without printing the
  // inventory, private paths, file contents or digests on failure.
  if (
    isDeepStrictEqual(report, { files: unchanged, omittedFiles: omittedFiles + 2, imported: false })
  ) {
    throw new Error("workspace review omitted both plain comparison documents");
  }
  assert.ok(
    isDeepStrictEqual(report, {
      files: [
        bootstrap,
        {
          ...metadata("docs/limits.txt", limits, "document-not-selected"),
          proposedDestination: "imported/limits.txt",
        },
        ...baseline.files,
        {
          ...metadata("memory/bounds.md", bounds, "document-not-selected"),
          proposedDestination: "imported/bounds.md",
        },
      ],
      omittedFiles,
      imported: false,
    }),
    "unexpected comparison workspace inventory",
  );
  return report;
}

async function verifyPairedWorkspaceComparisons(workspace, baseline, captureAndReview) {
  const marker = randomUUID();
  // Each file exercises a separate comparison. The earlier capture and all
  // of its rows and omissions remain the baseline for this stock backup.
  const documents = {
    "memory/paired-and.txt": "Apply both limits: 0<x && y>10.",
    "memory/paired-lines.md": "Warn when depth<minimum\n|| height>maximum.",
    "memory/paired-or.txt": "Outside the window: now<start||now>end.",
  };
  const controls = {
    "docs/boolean.txt": "<details open>",
    "docs/closing.txt": "</summary>",
    "docs/multiline.md": `<phase-note\n  xml:lang = 'en' title="Phase > 1" data-state=ready />`,
    "docs/uri.md": "See <https://example.test/guide>.",
    "docs/declaration.txt": "<!DOCTYPE note>",
    "docs/processing.txt": '<?review edition="2"?>',
    "docs/script.txt": "<script type=application/json>",
    "docs/terminal.txt": "Reset formatting: \u001b[0m",
  };
  const body = (text) => `${text}\n${marker}\n`;
  try {
    for (const [path, text] of Object.entries({ ...documents, ...controls })) {
      await writeFile(join(workspace, path), body(text), { flag: "wx" });
    }
  } catch {
    throw new Error("could not prepare the paired comparison workspace fixture");
  }

  const { stdout, stderr } = await captureAndReview();
  assert.ok(stderr === "" && !stdout.includes(marker), "workspace review disclosed file contents");
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw new Error("paired comparison review returned invalid JSON");
  }
  const omittedFiles = baseline.omittedFiles + Object.keys(controls).length;
  const rows = Object.entries(documents).map(([path, text]) => ({
    path,
    bytes: Buffer.byteLength(body(text)),
    sha256: createHash("sha256").update(body(text)).digest("hex"),
    proposedDestination: `imported/${basename(path)}`,
    disposition: "document-not-selected",
  }));
  // Diagnose the exact parent result, not any missing row or failed control.
  if (isDeepStrictEqual(report, { ...baseline, omittedFiles: omittedFiles + rows.length })) {
    throw new Error("workspace review omitted all three paired comparison documents");
  }
  assert.ok(
    isDeepStrictEqual(report, {
      files: [...baseline.files, ...rows],
      omittedFiles,
      imported: false,
    }),
    "unexpected paired comparison workspace inventory",
  );
  return report;
}

// Keep this probe callable with either CLI binary against the same stock producer.
export async function verifyImplicitMainWorkspace({ occ, root, verifierPath }) {
  const dir = await mkdtemp(join(await realpath(root), "implicit-workspace-"));
  try {
    const state = join(dir, ".openclaw");
    const workspace = join(state, "workspace");
    const config = join(state, "openclaw.json");
    const agentDir = join(state, "agents", "main", "agent");
    const document = `Captured notes: ${randomUUID()}\n`;
    await mkdir(join(workspace, "docs"), { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await writeFile(join(workspace, "docs", "notes.txt"), document);
    await writeFile(join(workspace, ".private-" + randomUUID()), document);
    const source = { cwd: dir, env: { PATH: verifierPath, HOME: dir, OPENCLAW_HOME: dir } };
    const capture = async (agents, file) => {
      await writeFile(config, JSON.stringify({ agents }));
      const { stdout } = await execute(
        "openclaw",
        ["backup", "create", "--verify", "--output", file, "--json"],
        source,
      ).catch(() => {
        throw new Error("stock could not create and verify the workspace fixture");
      });
      const result = JSON.parse(stdout);
      assert.ok(
        result.verified === true && result.onlyConfig === false && result.includeWorkspace === true,
      );
      return result;
    };
    const implicit = join(dir, "implicit.tar.gz");
    const { archiveRoot } = await capture({ entries: {} }, implicit);
    const readMember = async (name) => {
      const { stdout } = await execute(
        "tar",
        ["-xzOf", implicit, "--", archiveRoot + "/" + name],
        source,
      ).catch(() => {
        throw new Error("could not read the verified workspace fixture");
      });
      return JSON.parse(stdout);
    };
    // Check what stock actually archived: one resolved main root, but no authored main entry.
    const manifest = await readMember("manifest.json");
    assert.ok(
      isDeepStrictEqual(manifest.paths.agentRoots, [{ agentId: "main", sourcePath: agentDir }]),
    );
    assert.ok(
      isDeepStrictEqual(manifest.paths.workspaceDirs, [workspace]) &&
        manifest.paths.configSourcePath === config,
    );
    const authored = await readMember("payload/posix" + config);
    assert.ok(
      isDeepStrictEqual(authored.agents, { entries: {} }),
      "stock changed the archived roster",
    );

    const layoutRefusal =
      "Error: workspace review requires one default main Agent, its default POSIX workspace inside the state directory, and an unambiguous full backup";
    const review = (file) =>
      withImportScratch(dir, (TMPDIR) =>
        execute(occ, ["agent", "import", "--review-workspace", "--archive", file, "-o", "json"], {
          cwd: dir,
          env: { PATH: verifierPath, HOME: dir, TMPDIR },
        }).catch((error) => {
          if (error.code === 1 && error.stdout === "" && error.stderr === layoutRefusal + "\n") {
            throw new Error(layoutRefusal);
          }
          throw new Error("unexpected workspace review failure");
        }),
      );
    const expected = {
      files: [
        {
          path: "docs/notes.txt",
          bytes: Buffer.byteLength(document),
          sha256: createHash("sha256").update(document).digest("hex"),
          proposedDestination: "imported/notes.txt",
          disposition: "document-not-selected",
        },
      ],
      omittedFiles: 1,
      imported: false,
    };
    const checkReview = async () => {
      const { stdout, stderr } = await review(implicit);
      assert.ok(
        stderr === "" && isDeepStrictEqual(JSON.parse(stdout), expected),
        "unexpected offline inventory",
      );
    };
    // Compare with the same expected metadata while the authored source is
    // present, then again after replacement and removal of this fixture's state.
    await checkReview();
    // Stock supports an explicit fleet. Its verified backup is not a single-main layout.
    const fleet = join(dir, "fleet.tar.gz");
    const explicit = await capture(
      { ownership: "explicit", entries: { main: {}, second: {} } },
      fleet,
    );
    assert.ok(
      isDeepStrictEqual(explicit.agentRoots.map((r) => r.agentId).sort(), ["main", "second"]),
      "stock did not capture both explicit owners",
    );
    const comparisons = await verifyWorkspaceComparisons(workspace, expected, async () => {
      const archive = join(dir, "comparisons.tar.gz");
      await capture({ entries: {} }, archive);
      return review(archive);
    });
    const paired = await verifyPairedWorkspaceComparisons(workspace, comparisons, async () => {
      const archive = join(dir, "paired-comparisons.tar.gz");
      await capture({ entries: {} }, archive);
      return review(archive);
    });
    // The same comparison files must remain visible when the stock workspace
    // gains a multiline tag with an unquoted value and a boolean attribute.
    const marker = randomUUID();
    const panel = `<details\n [summary]=ready #open />\n${marker}\n`;
    await writeFile(join(workspace, "docs/panel.txt"), panel, { flag: "wx" });
    const attributes = join(dir, "attribute-names.tar.gz");
    await capture({ entries: {} }, attributes);
    const { stdout, stderr } = await review(attributes);
    assert.ok(
      stderr === "" && !stdout.includes(marker),
      "workspace review disclosed file contents",
    );
    let report;
    try {
      report = JSON.parse(stdout);
    } catch {
      throw new Error("attribute review returned invalid JSON");
    }
    assert.ok(
      isDeepStrictEqual(report, { ...paired, omittedFiles: paired.omittedFiles + 1 }),
      "unexpected workspace inventory for an HTML attribute",
    );
    await rm(state, { recursive: true });
    await checkReview();
    await assert.rejects(review(fleet), { message: layoutRefusal });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyStockWorkspaceMatrix({ occ, root, verifierPath }) {
  await verifyStockWorkspaceConformance({
    root,
    verifierPath,
    review: (home, file) =>
      withImportScratch(home, (TMPDIR) =>
        execute(occ, ["agent", "import", "--review-workspace", "--archive", file, "-o", "json"], {
          cwd: home,
          env: { PATH: verifierPath, HOME: home, TMPDIR },
        }),
      ),
  });
}
