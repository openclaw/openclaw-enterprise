import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";

import cellsMatrix from "../fixtures/gateway-workspace-cells-matrix.json" with { type: "json" };
import inlineReferenceMatrix from "../fixtures/gateway-workspace-inline-reference-matrix.json" with { type: "json" };
import markdownMatrix from "../fixtures/gateway-workspace-markdown-matrix.json" with { type: "json" };
import mixedMatrix from "../fixtures/gateway-workspace-mixed-matrix.json" with { type: "json" };
import quantityMatrix from "../fixtures/gateway-workspace-quantity-matrix.json" with { type: "json" };
import tableMatrix from "../fixtures/gateway-workspace-table-matrix.json" with { type: "json" };

const execute = promisify(execFile);
const terminal96 = "a".repeat(96);
const terminal97 = "b".repeat(97);
const directory97 = "d".repeat(97);

// Independent decisions for this synthetic corpus, not output from either reviewer.
// Source paths and case-preserved destinations are private test inputs, not receipts.
export const workspaceConformanceExpected = {
  activate: ["AGENTS.md"],
  copy: [
    ["docs/Notes/paired.md", "imported/Notes/paired.md"],
    [`docs/${terminal96}.MD`, `imported/${terminal96}.MD`],
    [`memory/${directory97}/guide.txt`, `imported/${directory97}/guide.txt`],
  ],
  omit: [
    "CLAUDE.md",
    "GEMINI.md",
    "IDENTITY.md",
    "SOUL.md",
    "USER.md",
    "docs/.hidden/report.txt",
    "docs/ClAuDe.md",
    "docs/Nested/cLaUdE/guide.txt",
    `docs/${terminal97}.txt`,
    "docs/c0.txt",
    "docs/c1.txt",
    "docs/delete.txt",
    "docs/form.txt",
    "docs/format.txt",
    "docs/markup.md",
    "docs/runnable.txt",
    "docs/special.txt",
    "memory/GeMiNi.txt",
    "memory/gEmInI/notes.md",
  ],
};

export const workspaceRelationalExpected = {
  activate: [...workspaceConformanceExpected.activate],
  copy: [
    ...workspaceConformanceExpected.copy,
    ["memory/relational-all.md", "imported/relational-all.md"],
    ["memory/relational-either.txt", "imported/relational-either.txt"],
    ["memory/relational-margin.md", "imported/relational-margin.md"],
  ],
  omit: [
    ...workspaceConformanceExpected.omit,
    "docs/relational-attribute.md",
    "docs/relational-tag.txt",
  ],
};

export const workspaceOperandExpected = {
  activate: [...workspaceRelationalExpected.activate],
  copy: [
    ...workspaceRelationalExpected.copy,
    ["memory/zz-decimal.txt", "imported/zz-decimal.txt"],
    ["memory/zz-group.txt", "imported/zz-group.txt"],
    ["memory/zz-operand.txt", "imported/zz-operand.txt"],
  ],
  omit: [...workspaceRelationalExpected.omit, "memory/zz-boundary.txt", "memory/zz-later.txt"],
};

export const workspaceNumericExpected = {
  activate: [...workspaceOperandExpected.activate],
  copy: [
    ...workspaceOperandExpected.copy,
    ["memory/zzz-fraction.txt", "imported/zzz-fraction.txt"],
    ["memory/zzz-integer.txt", "imported/zzz-integer.txt"],
    ["memory/zzz-operand.txt", "imported/zzz-operand.txt"],
  ],
  omit: [...workspaceOperandExpected.omit, "memory/zzz-boundary.txt", "memory/zzz-later.txt"],
};

export const workspaceTokenExpected = {
  activate: [...workspaceNumericExpected.activate],
  copy: [
    ...workspaceNumericExpected.copy,
    ["memory/zzzz-integer.txt", "imported/zzzz-integer.txt"],
    ["memory/zzzz-name.txt", "imported/zzzz-name.txt"],
    ["memory/zzzz-scientific.txt", "imported/zzzz-scientific.txt"],
  ],
  omit: [...workspaceNumericExpected.omit, "memory/zzzz-boundary.txt", "memory/zzzz-later.txt"],
};

export const workspaceProseExpected = {
  activate: [...workspaceTokenExpected.activate],
  copy: [
    ...workspaceTokenExpected.copy,
    ["memory/zzzzz-colon.txt", "imported/zzzzz-colon.txt"],
    ["memory/zzzzz-continuation.txt", "imported/zzzzz-continuation.txt"],
    ["memory/zzzzz-ellipsis.txt", "imported/zzzzz-ellipsis.txt"],
  ],
  omit: [...workspaceTokenExpected.omit, "memory/zzzzz-boundary.txt", "memory/zzzzz-later.txt"],
};

export const workspaceSpanExpected = {
  activate: [...workspaceProseExpected.activate],
  copy: [
    ...workspaceProseExpected.copy,
    ["memory/zzzzzz-call.txt", "imported/zzzzzz-call.txt"],
    ["memory/zzzzzz-nested.txt", "imported/zzzzzz-nested.txt"],
    ["memory/zzzzzz-power.txt", "imported/zzzzzz-power.txt"],
  ],
  omit: [...workspaceProseExpected.omit, "memory/zzzzzz-later.txt", "memory/zzzzzz-missing.txt"],
};

export const workspaceGroupExpected = {
  activate: [...workspaceSpanExpected.activate],
  copy: [
    ...workspaceSpanExpected.copy,
    ["memory/zzzzzzz-arithmetic.txt", "imported/zzzzzzz-arithmetic.txt"],
    ["memory/zzzzzzz-call.txt", "imported/zzzzzzz-call.txt"],
    ["memory/zzzzzzz-nested.txt", "imported/zzzzzzz-nested.txt"],
  ],
  omit: [...workspaceSpanExpected.omit, "memory/zzzzzzz-later.txt", "memory/zzzzzzz-missing.txt"],
};

export const workspaceSidesExpected = {
  activate: [...workspaceGroupExpected.activate],
  copy: [
    ...workspaceGroupExpected.copy,
    ["memory/zzzzzzzz-arithmetic.txt", "imported/zzzzzzzz-arithmetic.txt"],
    ["memory/zzzzzzzz-both.txt", "imported/zzzzzzzz-both.txt"],
    ["memory/zzzzzzzz-call.txt", "imported/zzzzzzzz-call.txt"],
  ],
  omit: [
    ...workspaceGroupExpected.omit,
    "memory/zzzzzzzz-later.txt",
    "memory/zzzzzzzz-missing.txt",
  ],
};

export const workspaceDetachedExpected = {
  activate: [...workspaceSidesExpected.activate],
  copy: [
    ...workspaceSidesExpected.copy,
    ["memory/zzzzzzzzz-aside.txt", "imported/zzzzzzzzz-aside.txt"],
    ["memory/zzzzzzzzz-list.txt", "imported/zzzzzzzzz-list.txt"],
    ["memory/zzzzzzzzz-variant.txt", "imported/zzzzzzzzz-variant.txt"],
  ],
  omit: [
    ...workspaceSidesExpected.omit,
    "memory/zzzzzzzzz-call-gap.txt",
    "memory/zzzzzzzzz-list-tag.txt",
    "memory/zzzzzzzzz-note-tag.txt",
    "memory/zzzzzzzzz-pending.txt",
  ],
};

export const workspaceCompleteExpected = {
  activate: [...workspaceDetachedExpected.activate],
  copy: [
    ...workspaceDetachedExpected.copy,
    ["memory/zzzzzzzzzz-aside.txt", "imported/zzzzzzzzzz-aside.txt"],
    ["memory/zzzzzzzzzz-bullet.txt", "imported/zzzzzzzzzz-bullet.txt"],
    ["memory/zzzzzzzzzz-continued.txt", "imported/zzzzzzzzzz-continued.txt"],
    ["memory/zzzzzzzzzz-quoted.txt", "imported/zzzzzzzzzz-quoted.txt"],
    ["memory/zzzzzzzzzz-translated.txt", "imported/zzzzzzzzzz-translated.txt"],
  ],
  omit: [
    ...workspaceDetachedExpected.omit,
    "memory/zzzzzzzzzz-call-gap.txt",
    "memory/zzzzzzzzzz-cross.txt",
    "memory/zzzzzzzzzz-dangling.txt",
    "memory/zzzzzzzzzz-group.txt",
    "memory/zzzzzzzzzz-later.txt",
    "memory/zzzzzzzzzz-number.txt",
    "memory/zzzzzzzzzz-pending.txt",
    "memory/zzzzzzzzzz-unclosed.txt",
  ],
};

// Decisions are authored in the matrix, never inferred from scanner output.
// The paired runner also checks every archived byte commitment, including omissions.
function matrixExpected(rows, previous) {
  const copy = [];
  const omit = [];
  const metadata = [];
  for (const row of rows) {
    assert.match(row.id, /^[a-z][a-z0-9-]+$/);
    const name = "docs/" + row.id + ".md";
    const verdict = previous ? (row.parent ?? row.expect) : row.expect;
    assert.ok(verdict === "copy" || verdict === "omit");
    if (verdict === "copy") {
      copy.push([name, "imported/" + row.id + ".md"]);
    } else {
      omit.push(name);
    }
    metadata.push([
      name,
      Buffer.byteLength(row.text),
      createHash("sha256").update(row.text).digest("hex"),
    ]);
  }
  assert.deepEqual(
    metadata.map(([name]) => name),
    [...new Set(metadata.map(([name]) => name))].sort(),
  );
  return { activate: [], copy, omit, metadata };
}
export const workspaceInlineReferenceExpected = matrixExpected(inlineReferenceMatrix, false);
export const workspaceInlineReferenceParentExpected = matrixExpected(inlineReferenceMatrix, true);
export const workspaceMatrixExpected = matrixExpected(markdownMatrix, false);
export const workspaceMatrixParentExpected = matrixExpected(markdownMatrix, true);
export const workspaceQuantityExpected = matrixExpected(quantityMatrix, false);
export const workspaceQuantityParentExpected = matrixExpected(quantityMatrix, true);
export const workspaceTableExpected = matrixExpected(tableMatrix, false);
export const workspaceTableParentExpected = matrixExpected(tableMatrix, true);
export const workspaceCellsExpected = matrixExpected(cellsMatrix, false);
export const workspaceCellsParentExpected = matrixExpected(cellsMatrix, true);

export const workspaceMixedExpected = matrixExpected(mixedMatrix, false);
export const workspaceMixedParentExpected = matrixExpected(mixedMatrix, true);

function corpus(marker) {
  const files = new Map();
  const add = (path, text = "Notes", mode = 0o600) => {
    files.set(path, { body: text + "\n" + marker + "\n", mode });
  };
  add("AGENTS.md", "Startup\tlist:\r\n- One");
  add("docs/Notes/paired.md", "Bounds:\t0<x && y>10.\r\nOutside: now<start||now>end.");
  add(`docs/${terminal96}.MD`);
  add(`docs/${terminal97}.txt`);
  add(`memory/${directory97}/guide.txt`);
  // There are only four recognized activation names: keep one positive and
  // exercise the C0/DEL pair together here and individually in documents.
  add("SOUL.md", "Start\u000bhere\u007f");
  add("IDENTITY.md", "Name\u0085here");
  add("USER.md", "Greeting\u2060here");
  add("docs/c0.txt", "Word\u000bword");
  add("docs/delete.txt", "Word\u007fword");
  add("docs/c1.txt", "Word\u0085word");
  add("docs/format.txt", "Word\u2060word");
  // Keep the form on its own so another matched tag cannot hide its result.
  add("docs/form.txt", '<input @change="refresh">');
  add("docs/markup.md", 'Summary: <note title="Phase > 1">');
  add("docs/runnable.txt", "Notes", 0o700);
  // Only the sticky bit distinguishes this regular file; no executable payload.
  add("docs/special.txt", "Notes", 0o1600);
  add("docs/.hidden/report.txt");
  add("CLAUDE.md");
  add("GEMINI.md");
  add("docs/ClAuDe.md");
  add("memory/GeMiNi.txt");
  add("docs/Nested/cLaUdE/guide.txt");
  add("memory/gEmInI/notes.md");
  return files;
}

function expectedReport(files, decisions = workspaceConformanceExpected) {
  const metadata = (path) => {
    const { body } = files.get(path);
    return {
      path,
      bytes: Buffer.byteLength(body),
      sha256: createHash("sha256").update(body).digest("hex"),
    };
  };
  const { activate, copy, omit } = decisions;
  assert.ok(
    isDeepStrictEqual(
      [...files.keys()].sort(),
      [...activate, ...copy.map(([path]) => path), ...omit].sort(),
    ),
    "conformance corpus differs from its expected inventory",
  );
  return {
    files: [
      ...activate.map((path) => ({ ...metadata(path), disposition: "bootstrap-omitted" })),
      ...copy.map(([path, proposedDestination]) => ({
        ...metadata(path),
        proposedDestination,
        disposition: "document-not-selected",
      })),
    ],
    omittedFiles: omit.length,
    imported: false,
  };
}

async function capture(source, home, basename, expectedConfig) {
  const file = join(home, basename);
  const { stdout } = await execute(
    "openclaw",
    ["backup", "create", "--verify", "--output", file, "--json"],
    source,
  );
  const created = JSON.parse(stdout);
  assert.ok(
    created.verified === true && created.onlyConfig === false && created.includeWorkspace === true,
  );
  // Inspect stock output, without replacing any archived data or manifest entry.
  const entry = created.archiveRoot + "/manifest.json";
  const manifest = JSON.parse((await execute("tar", ["-xzOf", file, "--", entry], source)).stdout);
  const state = join(home, ".openclaw");
  const agent = join(state, "agents/main/agent");
  assert.ok(
    manifest.paths.stateDir === state &&
      isDeepStrictEqual(manifest.paths.workspaceDirs, [join(state, "workspace")]) &&
      isDeepStrictEqual(manifest.paths.agentRoots, [{ agentId: "main", sourcePath: agent }]) &&
      isDeepStrictEqual(manifest.postgresSnapshots, []) &&
      manifest.sqliteSnapshots.length === 2 &&
      manifest.sqliteSnapshots.some(
        (s) => s.role === "global" && s.sourcePath === join(state, "state/openclaw.sqlite"),
      ) &&
      manifest.sqliteSnapshots.some(
        (s) =>
          s.role === "agent" &&
          s.agentId === "main" &&
          s.sourcePath === join(agent, "openclaw-agent.sqlite"),
      ),
  );
  // Check the original file bytes, not a resolved config or a preview summary.
  const configEntry = created.archiveRoot + "/payload/posix" + state + "/openclaw.json";
  const config = await execute("tar", ["-xzOf", file, "--", configEntry], source);
  assert.equal(config.stdout, expectedConfig);
  return file;
}

export async function verifyStockWorkspaceConformance({ root, verifierPath, review }) {
  const home = await realpath(root)
    .then((directory) => mkdtemp(join(directory, "conformance-home-")))
    .catch(() => {
      throw new Error("Stock workspace conformance failed: private home");
    });
  const source = { cwd: home, env: { HOME: home, OPENCLAW_HOME: home, PATH: verifierPath } };
  const state = join(home, ".openclaw");
  const workspace = join(state, "workspace");
  let stage = "setup";
  try {
    await execute(
      "openclaw",
      ["setup", "--baseline", "--skip-bootstrap", "--workspace", workspace],
      source,
    );
    // Keep the real stock-initialized SQLite stores. The fixture has only the
    // default main owner and an entirely synthetic workspace of known extent.
    const configPath = join(state, "openclaw.json");
    const agents = { entries: { main: {} } };
    const original = JSON.stringify({ agents });
    await writeFile(configPath, original);
    await execute("openclaw", ["config", "validate"], source);
    await rm(workspace, { recursive: true });
    const checkMatrix = async (variant, rows, expected) => {
      await mkdir(join(workspace, "docs"), { recursive: true, mode: 0o700 });
      const files = new Map();
      for (const row of rows) {
        const name = "docs/" + row.id + ".md";
        files.set(name, { body: row.text, mode: 0o600 });
        await writeFile(join(workspace, name), row.text, { flag: "wx", mode: 0o600 });
      }
      stage = `${variant} capture`;
      const archive = await capture(source, home, `conformance-${variant}.tar.gz`, original);
      stage = `${variant} review`;
      const result = await review(home, archive);
      assert.equal(result.stderr, "");
      assert.ok(isDeepStrictEqual(JSON.parse(result.stdout), expectedReport(files, expected)));
    };
    stage = "mixed setup";
    await checkMatrix("mixed", mixedMatrix, workspaceMixedExpected);
    await rename(workspace, join(home, "mixed-workspace"));
    const files = corpus(randomUUID());
    const expected = expectedReport(files);
    for (const [name, { body, mode }] of files) {
      const file = join(workspace, name);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, body, { flag: "wx", mode: 0o600 });
      if (mode !== 0o600) {
        await chmod(file, mode);
      }
    }
    stage = "capture";
    const accepted = await capture(source, home, "conformance.tar.gz", original);
    const expectInventory = async (archive) => {
      const { stdout, stderr } = await review(home, archive);
      assert.ok(stderr === "" && isDeepStrictEqual(JSON.parse(stdout), expected));
    };
    stage = "review";
    await expectInventory(accepted);

    stage = "shell-disabled config";
    const disabled = JSON.stringify({
      agents,
      env: { shellEnv: { enabled: false, timeoutMs: 251 } },
    });
    await writeFile(configPath, disabled);
    await execute("openclaw", ["config", "validate"], source);
    stage = "shell-disabled capture";
    const sibling = await capture(source, home, "conformance-shell-disabled.tar.gz", disabled);
    stage = "shell-disabled review";
    await expectInventory(sibling);
    // Stock discovers legacy flat strings through its in-memory migration, but
    // the full backup must contain the authored config, not that projection.
    stage = "flat environment capture";
    const flat = JSON.stringify({ agents, env: { LANG: "C", vars: { LC_TIME: "C" } } });
    await writeFile(configPath, flat);
    const flatArchive = await capture(source, home, "conformance-flat-env.tar.gz", flat);
    stage = "flat environment review";
    await expectInventory(flatArchive);

    // The value names this synthetic home; even a harmless value for a layout
    // selector cannot establish independent ownership of the default workspace.
    stage = "flat layout capture";
    const flatLayout = JSON.stringify({ agents, env: { HOME: home } });
    await writeFile(configPath, flatLayout);
    const layoutArchive = await capture(source, home, "conformance-flat-layout.tar.gz", flatLayout);
    stage = "flat layout review";
    await assert.rejects(
      review(home, layoutArchive),
      (error) =>
        error.code === 1 &&
        error.stdout === "" &&
        error.stderr ===
          "Error: workspace review requires one default main Agent, its default POSIX workspace inside the state directory, and an unambiguous full backup\n",
    );

    stage = "restore original config";
    await writeFile(configPath, original);

    const expectConflict = async (name) => {
      stage = name + " capture";
      const archive = await capture(source, home, "conformance-" + name + ".tar.gz", original);
      stage = name + " review";
      await assert.rejects(
        review(home, archive),
        (error) =>
          error.code === 1 &&
          error.stdout === "" &&
          error.stderr ===
            "Error: workspace review refuses unsupported, duplicate or conflicting archive paths and entry types\n",
      );
    };
    // A real archived destination conflicts even when it is not a candidate.
    const occupied = join(workspace, "imported/Notes/paired.md");
    await mkdir(dirname(occupied), { recursive: true });
    await writeFile(occupied, "Occupied\n", { flag: "wx", mode: 0o600 });
    await expectConflict("occupied");
    await rm(join(workspace, "imported"), { recursive: true });

    // Both source paths are unambiguous on every filesystem. It is only their
    // proposed destination directories (Notes versus notes) that alias.
    await mkdir(join(workspace, "memory/notes"));
    await writeFile(join(workspace, "memory/notes/second.txt"), "Other notes\n", {
      flag: "wx",
      mode: 0o600,
    });
    await expectConflict("alias");

    // Keep the original corpus, config and stock stores; remove only the
    // conflict file before capturing this independent set of comparisons.
    stage = "relational setup";
    await rm(join(workspace, "memory/notes/second.txt"));
    const relationalFiles = new Map(files);
    for (const [name, body] of [
      ["memory/relational-all.md", "Both limits: 0<x && y>=10.\n"],
      ["memory/relational-either.txt", "Outside the window: now<start || now>=end.\n"],
      ["memory/relational-margin.md", "Check bounds: -12<temperature\n\t&& margin >= -2.5.\n"],
      ["docs/relational-attribute.md", 'Both limits: 0<x && y>=10. Form: <note [limit]=">=10">\n'],
      ["docs/relational-tag.txt", "Form: <note && ready>=10\n"],
    ]) {
      relationalFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "relational capture";
    const relational = await capture(source, home, "conformance-relational.tar.gz", original);
    stage = "relational review";
    const { stdout, stderr } = await review(home, relational);
    assert.equal(stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(stdout),
        expectedReport(relationalFiles, workspaceRelationalExpected),
      ),
    );

    // Capture a new sibling only after the unchanged relational archive passes.
    // Each file isolates one decision; no other tag can mask a copied document.
    stage = "operand setup";
    const operandFiles = new Map(relationalFiles);
    for (const [name, body] of [
      ["memory/zz-decimal.txt", "Ratio: 0<x && margin > .5.\n"],
      ["memory/zz-group.txt", "Bounds: 0<x && (margin >= 10).\n"],
      ["memory/zz-operand.txt", "Alternate: -2<score\n\t|| (marge) >= (-.25).\n"],
      ["memory/zz-boundary.txt", "Form: <x && (margin >= 10).\n"],
      ["memory/zz-later.txt", 'Ratio: 0<x && margin > .5. Later: <input @change="refresh">\n'],
    ]) {
      operandFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "operand capture";
    const operand = await capture(source, home, "conformance-operand.tar.gz", original);
    stage = "operand review";
    const operandResult = await review(home, operand);
    assert.equal(operandResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(operandResult.stdout),
        expectedReport(operandFiles, workspaceOperandExpected),
      ),
    );

    // A fresh stock capture preserves the operand gate above. Each new
    // eligible document needs its whole numeric token to finish the group.
    stage = "numeric setup";
    const numericFiles = new Map(operandFiles);
    for (const [name, body] of [
      ["memory/zzz-fraction.txt", "Tolerance: low<sample || ((ratio) > (-.75E-2)).\n"],
      ["memory/zzz-integer.txt", "Bounds: 0<x && (margin >= 1e+3).\n"],
      ["memory/zzz-operand.txt", "Range: -2<score || (+1.25E+2) > (-.5).\n"],
      ["memory/zzz-boundary.txt", "Form: <x && (margin >= 1e+3).\n"],
      ["memory/zzz-later.txt", 'Bounds: 0<x && (margin >= 1e+3). Later: <note [limit]="1e+3">\n'],
    ]) {
      numericFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "numeric capture";
    const numeric = await capture(source, home, "conformance-numeric.tar.gz", original);
    stage = "numeric review";
    const numericResult = await review(home, numeric);
    assert.equal(numericResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(numericResult.stdout),
        expectedReport(numericFiles, workspaceNumericExpected),
      ),
    );

    // Extend the numeric inventory (1 inactive instruction, 12 proposed copies,
    // 25 omissions) to 1/15/27. Isolate each decision in a separate file.
    stage = "token setup";
    const tokenFiles = new Map(numericFiles);
    for (const [name, body] of [
      ["memory/zzzz-integer.txt", "Capacity: 0<x && (margin >= 1_000).\n"],
      ["memory/zzzz-name.txt", "Queues: 0<x && (margin >= 12_items).\n"],
      ["memory/zzzz-scientific.txt", "Tolerance: low<sample || ((ratio) > (-.12_50E+3)).\n"],
      ["memory/zzzz-boundary.txt", "Form: <x && (margin >= 1_000).\n"],
      [
        "memory/zzzz-later.txt",
        'Limits: low<sample || (2nd-limit >= 2faEnabled). Later: <input @change="refresh">\n',
      ],
    ]) {
      tokenFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "token capture";
    const token = await capture(source, home, "conformance-token.tar.gz", original);
    stage = "token review";
    const tokenResult = await review(home, token);
    assert.equal(tokenResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(tokenResult.stdout),
        expectedReport(tokenFiles, workspaceTokenExpected),
      ),
    );

    // Each new file isolates one decision. Spaces in the paired comparison
    // also make its left half look like a start tag with boolean attributes.
    stage = "prose setup";
    const proseFiles = new Map(tokenFiles);
    for (const [name, body] of [
      ["memory/zzzzz-boundary.txt", "Form: <x && delay >= 1e-3:\n"],
      ["memory/zzzzz-colon.txt", "Use this rule, 0<x && delay >= 1e-3:\n"],
      ["memory/zzzzz-continuation.txt", "If min<load || retries > 2E+4:check the queue.\n"],
      ["memory/zzzzz-ellipsis.txt", "Waiting: min<load || rate > +.75E-2...\n"],
      ["memory/zzzzz-later.txt", "Use this rule, 0<x && delay >= 1e-3: see <details open>.\n"],
    ]) {
      proseFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "prose capture";
    const prose = await capture(source, home, "conformance-prose.tar.gz", original);
    stage = "prose review";
    const proseResult = await review(home, prose);
    assert.equal(proseResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(proseResult.stdout),
        expectedReport(proseFiles, workspaceProseExpected),
      ),
    );

    // Keep the missing operand separate from the later tag: either alone
    // must prevent a copy, even when the rest looks like a paired comparison.
    stage = "span setup";
    const spanFiles = new Map(proseFiles);
    for (const [name, body] of [
      ["memory/zzzzzz-call.txt", "Choose if low<sample || ticks >= (max(base, delta)//-2).\n"],
      ["memory/zzzzzz-later.txt", "0<x && elapsed > (timeout ** 2). Later: <details open>.\n"],
      ["memory/zzzzzz-missing.txt", "0<x && elapsed > (timeout **).\n"],
      ["memory/zzzzzz-nested.txt", "Wait if min<load || flags > ((active && ready) || paused).\n"],
      ["memory/zzzzzz-power.txt", "0<x && elapsed > (timeout ** 2).\n"],
    ]) {
      spanFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "span capture";
    const span = await capture(source, home, "conformance-span.tar.gz", original);
    stage = "span review";
    const spanResult = await review(home, span);
    assert.equal(spanResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(spanResult.stdout),
        expectedReport(spanFiles, workspaceSpanExpected),
      ),
    );

    // Change only the workspace after the span archive passes. Keep each
    // comparison separate so an unrelated exclusion cannot mask its result.
    stage = "group setup";
    const groupFiles = new Map(spanFiles);
    for (const [name, body] of [
      ["memory/zzzzzzz-arithmetic.txt", "0<x && (elapsed > timeout + 2).\n"],
      ["memory/zzzzzzz-call.txt", "low<sample || (rate >= max(base, drift) ** 2).\n"],
      ["memory/zzzzzzz-later.txt", "0<x && (elapsed > timeout + 2). Later: <details open>.\n"],
      ["memory/zzzzzzz-missing.txt", "0<x && (elapsed > timeout + ).\n"],
      ["memory/zzzzzzz-nested.txt", "min<load && ((ticks) > (delay + (offset * 2)) / count).\n"],
    ]) {
      groupFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "group capture";
    const group = await capture(source, home, "conformance-group.tar.gz", original);
    stage = "group review";
    const groupResult = await review(home, group);
    assert.equal(groupResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(groupResult.stdout),
        expectedReport(groupFiles, workspaceGroupExpected),
      ),
    );

    // Carry all 58 group files into a separate verified backup. The missing
    // final term and the later tag must each prevent a copy on their own.
    stage = "sides setup";
    const sidesFiles = new Map(groupFiles);
    for (const [name, body] of [
      ["memory/zzzzzzzz-arithmetic.txt", "0<x && (elapsed + 2 > timeout).\n"],
      [
        "memory/zzzzzzzz-both.txt",
        "min<load && (ticks + -.5E-2) * scale >= budget + 2 * factor.\n",
      ],
      ["memory/zzzzzzzz-call.txt", "low<sample || max(base, drift) ** 2 >= limit.\n"],
      ["memory/zzzzzzzz-later.txt", "0<x && (elapsed + 2 > timeout). Later: <details open>.\n"],
      ["memory/zzzzzzzz-missing.txt", "0<x && elapsed >= timeout +\n"],
    ]) {
      sidesFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "sides capture";
    const sides = await capture(source, home, "conformance-sides.tar.gz", original);
    stage = "sides review";
    const sidesResult = await review(home, sides);
    assert.equal(sidesResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(sidesResult.stdout),
        expectedReport(sidesFiles, workspaceSidesExpected),
      ),
    );

    // Extend the verified sides archive without changing it. The parent
    // omits all seven files; only the three complete comparisons gain copies.
    stage = "detached setup";
    const detachedFiles = new Map(sidesFiles);
    for (const [name, body] of [
      ["memory/zzzzzzzzz-aside.txt", "0<x && elapsed > timeout (see queue notes).\n"],
      ["memory/zzzzzzzzz-list.txt", "0<x && elapsed > timeout\n- **Action:** Retry\n"],
      [
        "memory/zzzzzzzzz-variant.txt",
        "Rate: low<sample || rate >= max (base, drift) * 2 (during peak hours).\n",
      ],
      ["memory/zzzzzzzzz-call-gap.txt", "0<x && elapsed > max (base,) (see queue notes).\n"],
      [
        "memory/zzzzzzzzz-list-tag.txt",
        "0<x && elapsed > timeout\n- **Action:** Open <details open>.\n",
      ],
      [
        "memory/zzzzzzzzz-note-tag.txt",
        "0<x && elapsed > timeout (see queue notes in <details open>).\n",
      ],
      ["memory/zzzzzzzzz-pending.txt", "0<x && elapsed > timeout +\n- **Action:** Retry\n"],
    ]) {
      detachedFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "detached capture";
    const detached = await capture(source, home, "conformance-detached.tar.gz", original);
    stage = "detached review";
    const detachedResult = await review(home, detached);
    assert.equal(detachedResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(detachedResult.stdout),
        expectedReport(detachedFiles, workspaceDetachedExpected),
      ),
    );

    // Capture the same stock workspace again only after the 70-file control
    // passes. Each addition isolates one classification in the private report.
    stage = "complete setup";
    const completeFiles = new Map(detachedFiles);
    for (const [name, body] of [
      ["memory/zzzzzzzzzz-aside.txt", "0<x && elapsed > timeout (see queue notes (section 2)).\n"],
      ["memory/zzzzzzzzzz-bullet.txt", "0<x && elapsed > timeout\n- > Retry once\n"],
      [
        "memory/zzzzzzzzzz-continued.txt",
        "0<x && elapsed > max (base - 1, drift)\n- 2 * factor.\n",
      ],
      [
        "memory/zzzzzzzzzz-quoted.txt",
        'low<sample || rate >= max (base - 1, drift) * 2 ("high load" note).\n',
      ],
      [
        "memory/zzzzzzzzzz-translated.txt",
        "min<load || latence >= plafond\r\n  + «Relancer la tâche».\n",
      ],
      [
        "memory/zzzzzzzzzz-call-gap.txt",
        "0<x && elapsed > max (base - drift,) (see notes (section 2)).\n",
      ],
      ["memory/zzzzzzzzzz-cross.txt", "0<x && elapsed > timeout (see notes <queue (section 2)).\n"],
      ["memory/zzzzzzzzzz-dangling.txt", "0<x && elapsed > timeout\n- max (base - 1, drift) *\n"],
      ["memory/zzzzzzzzzz-group.txt", "0<x && (elapsed > timeout (see notes (section 2))).\n"],
      [
        "memory/zzzzzzzzzz-later.txt",
        "0<x && elapsed > timeout\n- > Retry once; open <details open>.\n",
      ],
      ["memory/zzzzzzzzzz-number.txt", "0<x && elapsed > timeout\n- .25E-.\n"],
      ["memory/zzzzzzzzzz-pending.txt", "0<x && elapsed > timeout +\n- > Retry once\n"],
      [
        "memory/zzzzzzzzzz-unclosed.txt",
        '0<x && elapsed > timeout (see "queue notes" (section 2).\n',
      ],
    ]) {
      completeFiles.set(name, { body, mode: 0o600 });
      await writeFile(join(workspace, name), body, { flag: "wx", mode: 0o600 });
    }
    stage = "complete capture";
    const complete = await capture(source, home, "conformance-complete.tar.gz", original);
    stage = "complete review";
    const completeResult = await review(home, complete);
    assert.equal(completeResult.stderr, "");
    assert.ok(
      isDeepStrictEqual(
        JSON.parse(completeResult.stdout),
        expectedReport(completeFiles, workspaceCompleteExpected),
      ),
    );

    // The complete archive remains the fixed 83-file checkpoint. Start a
    // disjoint corpus with the same stock DBs/config; never revise its bytes.
    for (const [variant, rows, expected, preceding] of [
      ["matrix", markdownMatrix, workspaceMatrixExpected, "completed-workspace"],
      ["quantity", quantityMatrix, workspaceQuantityExpected, "matrix-workspace"],
      ["table", tableMatrix, workspaceTableExpected, "quantity-workspace"],
      ["cells", cellsMatrix, workspaceCellsExpected, "table-workspace"],
      [
        "inline-reference",
        inlineReferenceMatrix,
        workspaceInlineReferenceExpected,
        "cells-workspace",
      ],
    ]) {
      stage = `${variant} setup`;
      await rename(workspace, join(home, preceding));
      await checkMatrix(variant, rows, expected);
    }
  } catch {
    // Never forward an exec error, assertion diff, archive manifest or private path.
    throw new Error("Stock workspace conformance failed: " + stage);
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {
      throw new Error("Stock workspace conformance failed: cleanup");
    });
  }
}
