import assert from "node:assert/strict";
import { access, mkdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  aggregateArgs,
  createRunnerFixture,
  laneArgs,
  runRunnerSync,
  writeCleanupFixture,
  writeJson,
  writeRunnerManifest,
} from "../helpers/ci-runner-fixture.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { readAggregateReceipt } from "./ci-runner-aggregate-evidence.ts";

interface RunnerSummary {
  scope: string;
  status: string;
  testName?: string;
  counts: { passed: number; failed: number; skipped: number; todo: number; total: number };
  files: {
    path: string;
    nodeExitCode: number | null;
    tests: {
      name: string;
      status: string;
      error?: { location?: { file: string; line: number; column: number } };
    }[];
    cleanup: { status: string };
  }[];
  issues: {
    code: string;
    lane?: string;
    env?: string;
    name?: string;
    status?: string;
    file?: string;
    source?: { file: string; line: number; column: number; nesting: number };
  }[];
}

async function runCaseLane(
  root: string,
  lane: string,
  resultName: string,
  selectors: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
) {
  const resultsPath = join(root, "results", `${resultName}.json`);
  const result = runRunnerSync(
    [...laneArgs(root, lane, `state/${lane}.jsonl`, resultsPath), ...selectors],
    env,
  );
  assert.ifError(result.error);
  const summary: RunnerSummary = JSON.parse(await readFile(resultsPath, "utf8"));
  return { result, summary };
}

test("unknown selection options fail before running tests or writing receipts", async (t) => {
  const root = await createRunnerFixture(t);
  const file = "tests/integration/selected.test.mjs";
  const marker = join(root, "executed");
  await writeFile(
    join(root, file),
    `import test from "node:test"; import { writeFileSync } from "node:fs";
     test("selected", () => writeFileSync(${JSON.stringify(marker)}, "ran"));`,
  );
  await writeRunnerManifest(root, {
    lanes: { local: { files: [{ path: file, expectedTests: ["selected"] }] } },
  });
  for (const option of ["--fiel", "--test-nam"]) {
    const state = join(root, "state", `${option}.json`);
    const results = join(root, "results", `${option}.json`);
    const result = runRunnerSync([
      ...laneArgs(root, "local", state, results),
      ...(option === "--fiel" ? [option, file] : ["--file", file, option, "selected"]),
    ]);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`Unsupported option: ${option}`));
    for (const path of [marker, state, results]) {
      await assert.rejects(access(path), { code: "ENOENT" });
    }
  }
});

test("focused runs retain case enforcement and cleanup but cannot complete a full lane", async (t) => {
  const root = await createRunnerFixture(t);
  // Keep an independent witness of cleanup for the selected file.
  await writeCleanupFixture(root, "sync");
  const selectedPath = "tests/integration/first.test.mjs";
  const selected = { path: selectedPath, expectedTests: ["required case"] };
  await writeFile(
    join(root, selectedPath),
    'import test from "node:test"; test("required case", () => {});\n',
  );
  await writeFile(
    join(root, "tests/integration/second.test.mjs"),
    'throw new Error("unselected file executed");\n',
  );
  const fileOnlyLanes = {
    baseline: { files: [selected, { path: "tests/integration/second.test.mjs" }] },
    single: { files: [selected] },
  };
  await writeRunnerManifest(root, { lanes: fileOnlyLanes, groups: { ci: ["baseline"] } });
  const fileSelector = ["--file", selectedPath];
  for (const lane of ["baseline", "single"]) {
    const { result, summary } = await runCaseLane(root, lane, lane, fileSelector);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(summary.scope, "focused");
    assert.deepEqual(
      summary.files.map((file) => file.path),
      [selectedPath],
    );
    assert.equal(summary.files[0]?.cleanup.status, "passed");
    assert.equal(await readFile(join(root, `state/${lane}.jsonl`), "utf8"), `${selectedPath}\n`);
    // Even a one-file lane cannot turn explicitly focused proof into full qualification.
    const aggregated = runRunnerSync(aggregateArgs(root, lane));
    const evidence = readAggregateReceipt(aggregated, 1);
    assert.ok(evidence.issues.some(({ code }) => code === "focused-lane-evidence"));
    if (lane === "baseline") {
      assert.ok(evidence.issues.some(({ code }) => code === "missing-lane-evidence"));
    }
  }
  // The literal name must reach the actual Node child. The other required
  // case must not execute, but the result remains focused evidence.
  const testName = "required case";
  const checkSelectedName = async (name: string, resultName: string) => {
    await writeRunnerManifest(root, {
      lanes: {
        single: {
          files: [{ path: selectedPath, expectedTests: [name, "unselected required case"] }],
        },
      },
    });
    await writeFile(
      join(root, selectedPath),
      `import test from "node:test";
      test(${JSON.stringify(name)}, () => {});
      test("unselected required case", () => { throw new Error("unselected case executed"); });\n`,
    );
    // A leading switch-like name needs the equals form; the throwing sibling
    // proves that exactly the selected literal reaches the child.
    const selector = name.startsWith("--") ? [`--test-name=${name}`] : ["--test-name", name];
    const { result, summary: evidence } = await runCaseLane(root, "single", resultName, [
      ...fileSelector,
      ...selector,
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(evidence.scope, "focused");
    assert.equal(evidence.testName, name);
    assert.deepEqual(evidence.counts, { passed: 1, failed: 0, skipped: 0, todo: 0, total: 1 });
    assert.deepEqual(
      evidence.files[0]?.tests.map(({ name }) => name),
      [name],
    );
    assert.equal(evidence.files[0]?.cleanup.status, "passed");
  };

  // This aggregate control needs the canonical single-lane filename again.
  await unlink(join(root, "results/single.json"));
  await checkSelectedName(testName, "single");
  const filteredAggregate = runRunnerSync(aggregateArgs(root, "single"));
  const filteredEvidence = readAggregateReceipt(filteredAggregate, 1);
  assert.ok(filteredEvidence.issues.some(({ code }) => code === "focused-lane-evidence"));

  // Node can also match trimmed ancestry. Reject every extra or differently
  // named test, and reject suites/subtests even when named as the file wrapper.
  const invalidNames = [
    {
      name: "no match",
      testName: "absent",
      source: 'test("required case", () => {});',
      issue: "invalid-test-selection",
    },
    {
      name: "unregistered existing case",
      testName: "unregistered",
      source: 'test("unregistered", () => {});',
      issue: "invalid-test-selection",
    },
    {
      name: "missing selected expectation",
      source: 'test("different case", () => {});',
      issue: "missing-expected-test",
    },
    {
      name: "trimmed name is not exact",
      source: 'test(" required case ", () => {});',
      issue: "unexpected-test-selection",
    },
    {
      name: "additional trimmed name",
      source: 'test("required case", () => {}); test(" required case ", () => {});',
      issue: "unexpected-test-selection",
    },
    {
      name: "duplicate exact name",
      source: 'test("required case", () => {}); test("required case", () => {});',
      issue: "unexpected-test-selection",
    },
    {
      name: "selected skip",
      source: 'test.skip("required case", () => {});',
      issue: "unexpected-skip",
    },
    { name: "selected todo", source: 'test.todo("required case");', issue: "unexpected-skip" },
    {
      name: "nested case",
      source: 'test("required case", async (t) => { await t.test("descendant", () => {}); });',
      issue: "unsupported-test-selection",
    },
    {
      name: "nested case named as the file wrapper",
      source:
        'test("required case", async (t) => { await t.test(new URL(import.meta.url).pathname, () => {}); });',
      issue: "unsupported-test-selection",
    },
    {
      name: "suite",
      source: 'describe("required case", () => { test("descendant", () => {}); });',
      issue: "unsupported-test-selection",
    },
    {
      name: "nested suite named as the file wrapper",
      source:
        'describe("required case", () => { describe(new URL(import.meta.url).pathname, () => {}); });',
      issue: "unsupported-test-selection",
    },
  ];
  for (const [index, scenario] of invalidNames.entries()) {
    await writeFile(
      join(root, selectedPath),
      `import test, { describe } from "node:test";\n${scenario.source}\n`,
    );
    const { result, summary: evidence } = await runCaseLane(
      root,
      "single",
      `invalid-name-${index}`,
      [...fileSelector, "--test-name", scenario.testName ?? testName],
    );
    assert.equal(result.status, 1, `${scenario.name}: ${result.stderr}`);
    assert.ok(
      evidence.issues.some(({ code }) => code === scenario.issue),
      JSON.stringify(evidence.issues),
    );
    assert.equal(evidence.scope, "focused");
    assert.equal(evidence.testName, scenario.testName ?? testName);
    if (scenario.issue === "invalid-test-selection") {
      assert.deepEqual(evidence.files, []);
    } else {
      assert.equal(evidence.files[0]?.cleanup.status, "passed");
    }
  }

  // Regex metacharacters are literal. A 256-byte UTF-8 name is accepted, and
  // the manifest and reported name must both match exactly.
  const literalNames = ["--dry-run=preserves state", "literal [case].* /i", "é".repeat(128)];
  for (const [index, name] of literalNames.entries()) {
    await checkSelectedName(name, `literal-name-${index}`);
  }

  // Restore the file-only lanes for their unchanged missing-case contract.
  await writeRunnerManifest(root, { lanes: fileOnlyLanes, groups: { ci: ["baseline"] } });
  // A green Node process is insufficient when the selected file omits its required case.
  await writeFile(
    join(root, selectedPath),
    'import test from "node:test"; test("different case", () => {});\n',
  );
  const { result: missing, summary } = await runCaseLane(
    root,
    "baseline",
    "missing-case",
    fileSelector,
  );
  assert.equal(missing.status, 1, missing.stderr);
  assert.ok(summary.issues.some(({ code }) => code === "missing-expected-test"));
  assert.equal(summary.files[0]?.cleanup.status, "passed");
  const stateBefore = await readFile(join(root, "state/baseline.jsonl"), "utf8");
  const invalidPaths = [
    "tests/integration/unknown.test.mjs",
    "tests/integration/../integration/first.test.mjs",
  ];
  for (const [index, path] of invalidPaths.entries()) {
    const { result: invalid, summary: rejected } = await runCaseLane(
      root,
      "baseline",
      `invalid-file-${index}`,
      ["--file", path],
    );
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.deepEqual(rejected.files, []);
    assert.ok(rejected.issues.some(({ code }) => code === "invalid-file-selection"));
    assert.equal(await readFile(join(root, "state/baseline.jsonl"), "utf8"), stateBefore);
  }
});

test("run fails missing expected tests, skipped expected tests, skips, todos, and missing required env", async (t) => {
  const root = await createRunnerFixture(t);
  const path = "tests/integration/skips.test.mjs";
  const lane = "lane";
  const laneInput = "CI_RUNNER_REQUIRED_INPUT";
  const fileInput = "CI_RUNNER_FILE_INPUT";
  const clearedInputs = { [laneInput]: undefined, [fileInput]: undefined };
  const suppliedValue = "fixture-input";
  const inputFile = { path, expectedTests: ["accepted input"] };

  // A top-level marker distinguishes refusing the input from a child that starts and fails.
  await writeFile(
    join(root, path),
    [
      'import assert from "node:assert/strict";',
      'import { readFileSync, writeFileSync } from "node:fs";',
      'import test from "node:test";',
      'const inputs = new URL("./required-input.json", import.meta.url);',
      'const { marker, variable, expectedValue } = JSON.parse(readFileSync(inputs, "utf8"));',
      'writeFileSync(marker, "started\\n");',
      'test("accepted input", () => assert.equal(process.env[variable], expectedValue));',
    ].join("\n"),
  );

  for (const { scope, variable, definition } of [
    {
      scope: "lane",
      variable: laneInput,
      definition: { files: [inputFile], requiredEnv: [laneInput] },
    },
    {
      scope: "file",
      variable: fileInput,
      definition: { files: [{ ...inputFile, requiredEnv: [fileInput] }] },
    },
  ]) {
    const marker = join(root, "state", scope + "-child-started");
    await writeJson(join(root, "tests/integration/required-input.json"), {
      marker,
      variable,
      expectedValue: suppliedValue,
    });
    await writeRunnerManifest(root, { lanes: { [lane]: definition } });

    const missing = await runCaseLane(root, lane, scope + "-missing", [], clearedInputs);
    assert.deepEqual(
      missing.summary.issues.map(({ code, env, lane }) => [code, env, lane]),
      [["missing-env", variable, lane]],
    );
    assert.equal(missing.result.status, 1, missing.result.stderr);
    assert.deepEqual(
      missing.summary.files.map(({ path, nodeExitCode, tests }) => ({ path, nodeExitCode, tests })),
      [{ path, nodeExitCode: null, tests: [] }],
    );
    await assert.rejects(readFile(marker, "utf8"), { code: "ENOENT" });

    // Supply only the missing variable to the same manifest and child.
    const supplied = await runCaseLane(root, lane, scope + "-supplied", [], {
      ...clearedInputs,
      [variable]: suppliedValue,
    });
    assert.equal(supplied.result.status, 0, supplied.result.stderr);
    assert.deepEqual(supplied.summary.issues, []);
    assert.equal(supplied.summary.files[0]?.nodeExitCode, 0);
    assert.deepEqual(
      supplied.summary.files[0]?.tests.map(({ name, status }) => [name, status]),
      [["accepted input", "passed"]],
    );
    assert.equal(await readFile(marker, "utf8"), "started\n");
  }

  await writeFile(
    join(root, path),
    [
      'import assert from "node:assert/strict";',
      'import test, { describe } from "node:test";',
      'test("ordinary pass", () => assert.equal(1, 1));',
      'test("expected but skipped", { skip: "not allowed for expected" }, () => {});',
      'test("expected but skipped", () => {});',
      'test("unexpected skipped case", { skip: "missing prerequisite" }, () => {});',
      'test("todo case", { todo: "missing prerequisite" }, () => {});',
      // A skipped suite reports no test event for the cases it never registered.
      'describe("skipped suite", { skip: "missing prerequisite" }, () => {',
      '  test("hidden case", () => assert.fail("must not run"));',
      "});",
      "",
    ].join("\n"),
  );
  await writeRunnerManifest(root, {
    lanes: {
      [lane]: {
        files: [
          { path, expectedTests: ["ordinary pass", "expected but skipped", "missing named case"] },
        ],
      },
    },
  });
  const { result: selected, summary } = await runCaseLane(root, lane, "case-policy");
  assert.equal(selected.status, 1, selected.stderr);
  assert.deepEqual(summary.issues.map(({ code, name, status }) => [code, name, status]).sort(), [
    ["expected-test-not-passed", "expected but skipped", "skipped"],
    ["missing-expected-test", "missing named case", undefined],
    ["unexpected-skip", "expected but skipped", "skipped"],
    ["unexpected-skip", "skipped suite", "skipped"],
    ["unexpected-skip", "todo case", "todo"],
    ["unexpected-skip", "unexpected skipped case", "skipped"],
  ]);
  assert.deepEqual(
    summary.files[0]?.tests.map(({ name, status }) => [name, status]),
    [
      ["ordinary pass", "passed"],
      ["expected but skipped", "skipped"],
      ["expected but skipped", "passed"],
      ["unexpected skipped case", "skipped"],
      ["todo case", "todo"],
    ],
  );
  function assertSuiteSource(issue: RunnerSummary["issues"][number] | undefined) {
    assert.ok(issue?.source);
    assert.equal(issue.file, path);
    const { file, line, column, nesting } = issue.source;
    assert.equal(file, path);
    assert.ok(Number.isSafeInteger(line) && line > 0);
    assert.ok(Number.isSafeInteger(column) && column > 0);
    assert.equal(nesting, 0);
  }
  assertSuiteSource(summary.issues.find((entry) => entry.name === "skipped suite"));
  // Every issue is named in the job log, which keeps every attempt.
  for (const line of [
    `run-tests: issue missing-expected-test ${path}: expected test did not run: missing named case`,
    `run-tests: issue expected-test-not-passed ${path}: expected test did not pass: expected but skipped`,
    `run-tests: issue unexpected-skip ${path}: selected test did not run to completion: expected but skipped`,
    `run-tests: issue unexpected-skip ${path}: selected test did not run to completion: unexpected skipped case`,
    `run-tests: issue unexpected-skip ${path}: selected test did not run to completion: todo case`,
    `run-tests: issue unexpected-skip ${path}: selected suite did not run its tests: skipped suite`,
  ]) {
    assert.ok(selected.stderr.split("\n").includes(line), line);
  }

  // Match Node's file argument even if the temporary directory is a symlink.
  const pass = { path, expectedTests: [path] };
  for (const [kind, declaration] of [
    [
      "suite",
      `describe(name, { skip: "missing [suite].*" }, () => {
        test("hidden case", () => { throw new Error("skipped suite child ran"); });
      });`,
    ],
    ["skip", 'test(name, { skip: "missing [case].*" }, () => {});'],
    ["todo", 'test(name, { todo: "pending [case].*" });'],
    ["throwing-todo", 'test(name, { todo: true }, () => { throw new Error("pending"); });'],
    ["relative-skip", `test.skip(${JSON.stringify(path)}, () => {});`],
  ] as const) {
    const fixture = await createRunnerFixture(t);
    await writeCleanupFixture(fixture);
    await writeRunnerManifest(fixture, { lanes: { [lane]: { files: [pass] } } });
    const source = `import test, { describe } from "node:test";
      const name = ${JSON.stringify(join(fixture, path))};
      test(${JSON.stringify(path)}, () => {});
      ${declaration}\n`;
    await writeFile(join(fixture, path), source);
    const { result, summary: evidence } = await runCaseLane(fixture, lane, kind);
    assert.equal(result.status, 1, result.stderr);
    let logText = result.stderr;
    if (kind === "throwing-todo") {
      // A thrown error has a separate diagnostics artifact. Only its locator is absolute.
      const diagnostic = join(fixture, "state", `${lane}.jsonl.diagnostics.json`);
      const locator = `are in ${diagnostic} (artifact diagnostics-`;
      assert.ok(logText.includes(locator));
      await access(diagnostic);
      const location = evidence.files[0]?.tests[1]?.error?.location;
      assert.equal(location?.file, path);
      assert.ok(location.line > 0 && location.column > 0);
      logText = logText.replace(locator, "");
    }
    assert.ok(!logText.includes(fixture), `${kind}: issue log exposed the fixture root`);
    assert.equal(evidence.scope, "full");
    assert.equal(evidence.status, "failed");
    const files = evidence.files.map((file) => [file.path, file.nodeExitCode, file.cleanup.status]);
    assert.deepEqual(files, [[path, 0, "passed"]]);

    assert.ok(evidence.files[0] && !Object.hasOwn(evidence.files[0], "fileFailure"));
    const pending = kind === "todo" || kind === "throwing-todo";
    const disposition = pending ? "todo" : "skipped";
    const expectedIssues = [["unexpected-skip", path, path, disposition]];
    if (kind === "relative-skip") {
      expectedIssues.unshift(["expected-test-not-passed", path, path, "skipped"]);
    }
    assert.deepEqual(
      evidence.issues.map(({ code, file, name, status }) => [code, file, name, status]),
      expectedIssues,
    );
    const rows = [[path, "passed"]];
    if (kind === "suite") {
      assertSuiteSource(evidence.issues[0]);
    } else {
      const skip = evidence.issues.find(({ code }) => code === "unexpected-skip");
      assert.equal(skip?.source, undefined);
      rows.push([path, disposition]);
    }
    const tests = evidence.files[0]?.tests;
    assert.ok(tests);
    const cases = tests.map(({ name, status }) => [name, status]);
    assert.deepEqual(cases, rows);
    assert.ok(!JSON.stringify(tests).includes(fixture), `${kind}: tests exposed the fixture root`);
    const skipped = Number(kind === "skip" || kind === "relative-skip");
    const todo = Number(pending);
    assert.deepEqual(evidence.counts, { passed: 1, failed: 0, skipped, todo, total: rows.length });
    const issueLog = `run-tests: issue unexpected-skip ${path}: `;
    const log = result.stderr.split("\n").find((line) => line.startsWith(issueLog));
    assert.ok(log?.endsWith(`: ${path}`), `missing ${kind} issue for ${path}`);

    if (kind !== "suite") {
      // Force aggregate to revalidate the recorded cases, even with contradictory success.
      for (const status of ["failed", "passed"]) {
        await writeJson(join(fixture, "results", `${lane}.json`), {
          ...evidence,
          status: "passed",
          exitCode: 0,
          files: evidence.files.map((file) => ({ ...file, status })),
        });
        const aggregate = readAggregateReceipt(runRunnerSync(aggregateArgs(fixture, lane)), 1);
        const expected = status === "failed" ? ["lane-file-failed"] : [];
        if (kind === "relative-skip") {
          expected.push("expected-test-not-passed");
        } else if (status === "passed") {
          expected.push("invalid-test-evidence");
        }
        assert.deepEqual(
          aggregate.issues.map(({ code }) => code),
          expected,
        );
      }
    }
  }

  // Filesystem traversal follows the symlink before '..'; lexical normalization
  // instead points at the unrelated in-tree helper and must not supply a source.
  const external = await temporaryDirectory(t, "ci-runner-source-");
  await mkdir(join(external, "deep"));
  await symlink(join(external, "deep"), join(root, "link"), "dir");
  await writeFile(join(root, "helper.mjs"), "// Not the source of the skipped suite.\n");
  await writeFile(
    join(external, "helper.mjs"),
    'describe("external skipped suite", { skip: true }, () => {});\n',
  );
  await writeRunnerManifest(root, {
    lanes: { [lane]: { files: [{ path, expectedTests: ["ordinary pass"] }] } },
  });
  const filenames = { absolute: `${root}/link/../helper.mjs`, relative: "link/../helper.mjs" };
  for (const [spelling, filename] of Object.entries(filenames)) {
    await writeFile(
      join(root, path),
      [
        'import { readFileSync } from "node:fs";',
        'import test, { describe } from "node:test";',
        'import { runInNewContext } from "node:vm";',
        'test("ordinary pass", () => {});',
        `const filename = ${JSON.stringify(filename)};`,
        'runInNewContext(readFileSync(filename, "utf8"), { describe }, { filename });',
      ].join("\n"),
    );
    const { result: escaped, summary: escapedSummary } = await runCaseLane(root, lane, spelling);
    assert.equal(escaped.status, 1, escaped.stderr);
    assert.equal(escapedSummary.files[0]?.nodeExitCode, 0);
    assert.deepEqual(
      escapedSummary.files[0]?.tests.map(({ name, status }) => [name, status]),
      [["ordinary pass", "passed"]],
    );
    assert.deepEqual(
      escapedSummary.issues.map(({ code, file, name, status, source }) => [
        code,
        file,
        name,
        status,
        source,
      ]),
      [["unexpected-skip", path, "external skipped suite", "skipped", undefined]],
      filename,
    );
  }
});
