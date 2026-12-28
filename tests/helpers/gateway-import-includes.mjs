import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

// The stock capture emits explicit config assets outside state and a covered
// config declaration for the leaf inside state. Only the real draft crosses OCC.
export async function verifyArchivedIncludes({
  root,
  home,
  marker,
  sourceConfig,
  stock,
  preview,
  observe,
}) {
  const config = join(home, "include-preview.json");
  const parts = await mkdtemp(join(home, "includes-"));
  const state = dirname(sourceConfig);
  assert.ok(state.startsWith(home + "/"), "standalone state must belong to the fixture");
  const leaf = join(state, "captured-preferences.json");
  const first = join(parts, "first.json");
  const second = join(parts, "second.json");
  const json = (file, value) => writeFile(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  const command = (...args) => stock(config, ...args);
  const capture = async (name) => {
    const file = join(root, name + ".tar.gz");
    await command("backup", "create", "--verify", "--output", file);
    return file;
  };
  await json(leaf, {
    agents: { defaults: { thinkingDefault: "low" } },
    env: { vars: { IMPORT_MARKER: marker } },
  });
  await json(first, {
    $include: relative(parts, leaf),
    agents: { defaults: { verboseDefault: "on" } },
  });
  const later = { agents: { defaults: { verboseDefault: "off", thinkingDefault: "high" } } };
  await json(second, later);
  await json(config, {
    $include: [relative(home, first), relative(home, second)],
    agents: { defaults: { verboseDefault: "full" } },
    gateway: { mode: "local" },
  });
  await command("config", "validate");
  for (const [key, expected] of [
    ["verboseDefault", "full"],
    ["thinkingDefault", "high"],
  ]) {
    assert.ok(
      JSON.parse((await command("config", "get", "agents.defaults." + key, "--json")).stdout) ===
        expected,
      "stock include precedence differs",
    );
  }
  const archived = await capture("nested-includes");
  const before = await observe(archived);
  assert.ok(before.stderr === "", "unexpected preview diagnostics");
  assert.ok(
    ![marker, "IMPORT_MARKER", "second.json", '"full"', '"high"'].some((value) =>
      before.stdout.includes(value),
    ),
  );
  const report = JSON.parse(before.stdout);
  assert.equal(report.draftValidated, true);
  assert.equal(report.imported, false);
  assert.ok(report.settings.some((s) => s.path === "env" && s.disposition === "omitted"));

  // Stock OpenClaw accepts JSON5 and backs up the original bytes, not a
  // JSON reserialization. Preview deliberately refuses this verified input.
  await writeFile(second, "// JSON5 fragment\n" + JSON.stringify(later));
  const unsupported = await capture("json5-include");
  await rm(leaf);
  await rm(parts, { recursive: true });
  await writeFile(config, "{}");
  const after = await observe(archived);
  assert.ok(after.stderr === "", "unexpected replay diagnostics");
  assert.ok(
    isDeepStrictEqual(JSON.parse(after.stdout), report),
    "the archived report changed after source removal",
  );
  await assert.rejects(preview(unsupported), (error) => {
    assert.ok(error.stdout === "", "unexpected refusal output");
    assert.ok(
      /strict JSON in every archived configuration file/u.test(error.stderr),
      "missing JSON-only refusal",
    );
    assert.ok(!error.stderr.includes(marker) && !error.stderr.includes("second.json"));
    return true;
  });
}

// Observe must validate the actual OCC draft (full/high). Each layout gets its
// own primary, workspace and output; neither uses or modifies the default workspace.
export async function verifyWorkspaceCoveredIncludes({
  root,
  home,
  marker,
  sourceConfig,
  stock,
  observe,
}) {
  const state = dirname(sourceConfig);
  assert.ok(state.startsWith(home + "/"), "expected fixture-owned state");
  const scratch = await mkdtemp(join(root, "covered-archives-"));
  try {
    for (const layout of ["workspace", "state-workspace"]) {
      const workspace = await mkdtemp(join(layout === "workspace" ? home : state, "covered-work-"));
      const fragment = join(workspace, "preferences.json");
      const file = join(scratch, layout + ".tar.gz");
      const primary = join(home, "covered-config-" + randomUUID() + ".json");
      try {
        const json = (path, value) =>
          writeFile(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
        await json(fragment, {
          agents: { defaults: { verboseDefault: "full", thinkingDefault: "high" } },
          env: { vars: { IMPORT_MARKER: marker } },
        });
        await json(primary, {
          $include: relative(home, fragment),
          agents: { defaults: { workspace } },
          gateway: { mode: "local" },
        });
        await stock(primary, "config", "validate");
        for (const [key, want] of [
          ["verboseDefault", "full"],
          ["thinkingDefault", "high"],
        ]) {
          assert.ok(
            JSON.parse(
              (await stock(primary, "config", "get", "agents.defaults." + key, "--json")).stdout,
            ) === want,
            "stock preferences differ",
          );
        }
        const owner = layout === "workspace" ? workspace : state;
        const { manifest, hasAsset, covered } = await stockIncludeManifest({
          stock,
          primary,
          file,
          home,
          owner,
        });
        assert.ok(
          manifest.options.includeWorkspace === true &&
            manifest.paths.workspaceDirs.includes(workspace) &&
            hasAsset("config", primary) &&
            covered("config", fragment),
          "expected declared covered config",
        );
        if (layout === "workspace") {
          assert.ok(hasAsset("workspace", workspace), "expected included workspace");
        } else {
          assert.ok(
            hasAsset("state", state) && covered("workspace", workspace),
            "expected workspace covered by state",
          );
        }
        await observe(file, layout);
        await rm(primary);
        await rm(workspace, { recursive: true });
        await observe(file, layout);
      } finally {
        await rm(primary, { force: true });
        await rm(workspace, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function stockIncludeManifest({ stock, primary, file, home, owner }) {
  const created = JSON.parse(
    (await stock(primary, "backup", "create", "--verify", "--output", file, "--json")).stdout,
  );
  assert.ok(
    created.verified === true &&
      typeof created.archiveRoot === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}[+-]\d{2}-\d{2}-openclaw-backup$/u.test(
        created.archiveRoot,
      ),
    "expected verified stock archive",
  );
  // Inspect only the manifest of the fixture's own stock-created archive.
  const manifest = await promisify(execFile)(
    "tar",
    ["-xzOf", file, "--", created.archiveRoot + "/manifest.json"],
    {
      env: { PATH: process.env.PATH },
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    },
  )
    .then(({ stdout }) => JSON.parse(stdout))
    .catch(() => {
      throw new Error("could not read stock fixture manifest");
    });
  const hasAsset = (kind, source) =>
    manifest.assets.filter(
      (a) =>
        a.kind === kind &&
        a.sourcePath === source &&
        a.archivePath === created.archiveRoot + "/payload/posix" + source,
    ).length === 1;
  const covered = (kind, source) =>
    manifest.skipped.filter(
      (s) =>
        s.kind === kind &&
        s.sourcePath === source &&
        s.reason === "covered" &&
        [owner, "~/" + relative(home, owner), "$OPENCLAW_HOME/" + relative(home, owner)].includes(
          s.coveredBy,
        ),
    ).length === 1;
  return { manifest, hasAsset, covered };
}

// A baseline Agent directory can already contain SQLite state. Never remove it:
// only the private subdirectory returned by mkdtemp belongs to this probe.
export function verifyAgentCoveredIncludes(options) {
  return verifyAgentLayouts(options, ["state-agent", "agent"]);
}

// Only stock discovery sees the lexical symlink. Preview receives its archived
// spelling as metadata, never as an include path or a filesystem capability.
export function verifyCanonicalWorkspaceIncludes(options) {
  const reports = new Map();
  return verifyAgentLayouts(
    {
      ...options,
      observe: async (file, layout) => {
        const result = await options.observe(file, layout);
        assert.ok(
          result.stderr === "" &&
            ![options.marker, "IMPORT_MARKER", file, options.home, '"full"', '"high"'].some((v) =>
              result.stdout.includes(v),
            ),
          "expected redacted settings report",
        );
        const report = JSON.parse(result.stdout);
        assert.ok(
          report.draftValidated === true && report.imported === false,
          "expected unsaved validated draft",
        );
        if (reports.has(layout)) {
          assert.ok(
            isDeepStrictEqual(report, reports.get(layout)),
            "report changed after source removal",
          );
        } else {
          reports.set(layout, report);
        }
      },
    },
    ["canonical-workspace", "state-canonical-workspace"],
  );
}

async function verifyAgentLayouts({ root, home, marker, sourceConfig, stock, observe }, layouts) {
  const state = dirname(sourceConfig);
  assert.ok(state.startsWith(home + "/"), "expected fixture-owned state");
  const scratch = await mkdtemp(join(root, "agent-cover-archives-"));
  try {
    for (const layout of layouts) {
      const aliased = layout === "canonical-workspace" || layout === "state-canonical-workspace";
      const shared = aliased || layout === "shared" || layout === "state-shared";
      const external =
        layout === "agent" || layout === "shared" || layout === "canonical-workspace";
      const ownDirectory = external || shared;
      const directory = ownDirectory
        ? await mkdtemp(join(external ? home : state, "covered-main-"))
        : join(state, "agents", "main", "agent");
      const spelling = aliased ? join(scratch, layout + "-link") : directory;
      let fragmentRoot;
      let ownedPrimary = false;
      const primary = join(home, "agent-cover-" + randomUUID() + ".json");
      const file = join(scratch, layout + ".tar.gz");
      try {
        if (!ownDirectory) {
          await mkdir(directory, { recursive: true, mode: 0o700 });
        }
        if (aliased) {
          await symlink(directory, spelling, "dir");
        }
        fragmentRoot = await mkdtemp(join(directory, "config-fragment-"));
        const fragment = join(fragmentRoot, "preferences.json");
        await writeFile(
          fragment,
          JSON.stringify({
            agents: { defaults: { verboseDefault: "full", thinkingDefault: "high" } },
            env: { vars: { IMPORT_MARKER: marker } },
          }),
          { flag: "wx", mode: 0o600 },
        );
        const handle = await open(primary, "wx", 0o600);
        ownedPrimary = true;
        try {
          await handle.writeFile(
            JSON.stringify({
              $include: relative(home, fragment),
              agents: {
                ...(shared && { defaults: { workspace: spelling } }),
                entries: { main: ownDirectory ? { agentDir: directory } : {} },
              },
              gateway: { mode: "local" },
            }),
          );
        } finally {
          await handle.close();
        }
        await stock(primary, "config", "validate");
        for (const [key, want] of [
          ["verboseDefault", "full"],
          ["thinkingDefault", "high"],
        ]) {
          assert.ok(
            JSON.parse(
              (await stock(primary, "config", "get", "agents.defaults." + key, "--json")).stdout,
            ) === want,
            "stock Agent include preferences differ",
          );
        }
        const { manifest, hasAsset, covered } = await stockIncludeManifest({
          stock,
          primary,
          file,
          home,
          owner: external ? directory : state,
        });
        assert.ok(
          isDeepStrictEqual(manifest.paths.agentRoots, [
            { agentId: "main", sourcePath: directory },
          ]) &&
            hasAsset("config", primary) &&
            covered("config", fragment),
          "expected declared main Agent and covered config",
        );
        if (shared) {
          const roles = (rows) =>
            rows.filter((row) => row.sourcePath === directory).map((row) => row.kind);
          assert.ok(
            manifest.options.includeWorkspace === true &&
              manifest.paths.workspaceDirs.filter((dir) => dir === spelling).length === 1 &&
              isDeepStrictEqual(roles(manifest.assets), external ? ["workspace"] : []) &&
              isDeepStrictEqual(roles(manifest.skipped), external ? [] : ["workspace"]),
            "expected the workspace to win the shared main directory tie",
          );
          assert.ok(
            external
              ? hasAsset("workspace", directory)
              : hasAsset("state", state) && covered("workspace", directory),
            "expected one shared config owner",
          );
          if (aliased) {
            const verified = JSON.parse(
              (await stock(primary, "backup", "verify", file, "--json")).stdout,
            );
            assert.ok(
              isDeepStrictEqual(manifest.paths.workspaceDirs, [spelling]) &&
                roles(manifest.assets).length + roles(manifest.skipped).length === 1 &&
                !manifest.assets.some((a) => a.sourcePath === spelling) &&
                !manifest.skipped.some((s) => s.sourcePath === spelling) &&
                verified.symlinkCount === 0 &&
                verified.sqliteInventoryVerified === true,
              "expected an external spelling, one canonical workspace and no archived link",
            );
            await rm(spelling);
          }
        } else if (external) {
          assert.ok(hasAsset("agent", directory), "expected included Agent asset");
        } else {
          assert.ok(
            hasAsset("state", state) && covered("agent", directory),
            "expected main Agent covered by state",
          );
        }
        await observe(file, layout);
        await rm(primary);
        ownedPrimary = false;
        await rm(fragmentRoot, { recursive: true });
        fragmentRoot = undefined;
        await observe(file, layout);
      } finally {
        if (ownedPrimary) {
          await rm(primary, { force: true });
        }
        if (fragmentRoot) {
          await rm(fragmentRoot, { recursive: true, force: true });
        }
        if (ownDirectory) {
          await rm(directory, { recursive: true, force: true });
        }
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Backup discovery may repair the roster in memory. The captured authored file
// remains legacy JSON; verify those exact bytes before asking OCC to preview it.
export async function verifySharedAndLegacyIncludes({
  root,
  home,
  marker,
  sourceConfig,
  stock,
  observe,
  refuseLegacy,
}) {
  await verifyAgentLayouts({ root, home, marker, sourceConfig, stock, observe }, [
    "shared",
    "state-shared",
  ]);
  const scratch = await mkdtemp(join(root, "legacy-backup-"));
  try {
    const primary = join(scratch, "openclaw.json");
    const file = join(scratch, "legacy.tar.gz");
    const original =
      JSON.stringify({
        agents: {
          list: [{ id: "main" }],
          defaults: { verboseDefault: "full", thinkingDefault: "high" },
        },
        gateway: { mode: "local" },
        env: { vars: { IMPORT_MARKER: marker } },
      }) + "\n";
    await writeFile(primary, original, { flag: "wx", mode: 0o600 });
    const { manifest, hasAsset } = await stockIncludeManifest({ stock, primary, file, home });
    assert.ok(
      manifest.options.onlyConfig === false &&
        manifest.paths.configPath === primary &&
        manifest.paths.agentRoots?.length === 1 &&
        manifest.paths.agentRoots[0].agentId === "main" &&
        hasAsset("config", primary),
      "expected full stock backup with one main Agent",
    );
    const archived = await promisify(execFile)(
      "tar",
      ["-xzOf", file, "--", manifest.archiveRoot + "/payload/posix" + primary],
      { env: { PATH: process.env.PATH }, maxBuffer: 1024 * 1024, timeout: 30000 },
    ).catch(() => {
      throw new Error("cannot read archived fixture config");
    });
    assert.ok(archived.stdout === original, "stock must retain the authored legacy bytes");
    await rm(primary);
    await refuseLegacy(file);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
