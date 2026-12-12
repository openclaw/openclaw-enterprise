import assert from "node:assert/strict";
import { access, mkdir, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import type { RunnerIssue } from "../../scripts/ci/runner-inputs.ts";
import {
  createRunnerFixture,
  fixtureGitEnv,
  laneArgs,
  requireTestResult,
  runnerArtifactPaths,
  runRunnerSync,
  writeCleanupFixture,
  writeJson,
  writeRunnerManifest,
} from "../helpers/ci-runner-fixture.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { readAggregateReceipt, runAggregate } from "./ci-runner-aggregate-evidence.ts";
import {
  parseRunnerRecord,
  runnerNamedRows,
  runnerRecord,
  runnerRecords,
  runnerText,
} from "./ci-runner-result-records.ts";

function writeCases(root: string, lane: string, path: string, expectedTests?: string[]) {
  return writeRunnerManifest(root, { lanes: { [lane]: { files: [{ path, expectedTests }] } } });
}

async function runLane(
  root: string,
  lane: string,
  exit: 0 | 1,
  options: { result?: string; selectors?: string[]; env?: NodeJS.ProcessEnv } = {},
) {
  const { result = lane, selectors = [], env } = options;
  const { resultsPath } = runnerArtifactPaths(root, result);
  const journal = `state/${lane}.jsonl`;
  const state = join(root, journal);
  const args = laneArgs(root, lane, journal, resultsPath);
  const { error, status, stdout, stderr } = runRunnerSync([...args, ...selectors], env);
  assert.ifError(error);
  assert.equal(status, exit, stderr);
  const receipt = await readFile(resultsPath, "utf8");
  const summary = parseRunnerRecord(receipt, "lane summary");
  assert.equal(summary.exitCode, exit);
  assert.equal(summary.status, exit === 0 ? "passed" : "failed");
  assert.equal(summary.scope, selectors.length ? "focused" : "full");
  const files = runnerRecords(summary.files, "files");
  const issues = runnerRecords(summary.issues, "issues");
  return { root, state, resultsPath, summary, files, issues, receipt, stdout, stderr };
}

type Run = Awaited<ReturnType<typeof runLane>>;

function onlyFile(run: Run, path: string) {
  const [file] = run.files;
  assert.ok(file && run.files.length === 1, run.stderr);
  assert.equal(file.path, path);
  return file;
}

function cleanedFile(run: Run, path: string) {
  const file = onlyFile(run, path);
  assert.deepEqual(file.cleanup, { status: "passed" });
  return file;
}

function outcomes(file: Record<string, unknown>) {
  return runnerNamedRows(file.tests, "tests").map(({ name, status }) => [name, status]);
}

function aggregateIssues(root: string, lane: string) {
  return readAggregateReceipt(runAggregate(root, lane), 1).issues.map(({ code }) => code);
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
  await writeCases(root, "local", file, ["selected"]);
  for (const option of ["--fiel", "--test-nam"]) {
    const { statePath, resultsPath } = runnerArtifactPaths(root, option);
    const args = laneArgs(root, "local", statePath, resultsPath);
    const selectors = option === "--fiel" ? [option, file] : ["--file", file, option, "selected"];
    const result = runRunnerSync([...args, ...selectors]);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`Unsupported option: ${option}`));
    for (const path of [marker, statePath, resultsPath]) {
      await assert.rejects(access(path), { code: "ENOENT" });
    }
  }
});

test("focused runs retain case enforcement and cleanup but cannot complete a full lane", async (t) => {
  const root = await createRunnerFixture(t);
  await writeCleanupFixture(root, "sync");
  const path = "tests/integration/first.test.mjs";
  const other = "tests/integration/second.test.mjs";
  const required = "required case";
  const selected = { path, expectedTests: [required] };
  const selectors = ["--file", path];
  const writeTests = (body: string) =>
    writeFile(join(root, path), `import test, { describe } from "node:test";\n${body}\n`);

  await writeTests('test("required case", () => {});');
  await writeFile(join(root, other), 'throw new Error("unselected file executed");\n');
  await writeRunnerManifest(root, {
    lanes: { baseline: { files: [selected, { path: other }] }, single: { files: [selected] } },
    groups: { ci: ["baseline"] },
  });
  for (const lane of ["baseline", "single"]) {
    const run = await runLane(root, lane, 0, { selectors });
    cleanedFile(run, path);
    assert.equal(await readFile(run.state, "utf8"), `${path}\n`);
    // Even a one-file lane cannot qualify from focused evidence.
    const issues = aggregateIssues(root, lane);
    assert.ok(issues.includes("focused-lane-evidence"));
    if (lane === "baseline") {
      assert.ok(issues.includes("missing-lane-evidence"));
    }
  }

  // A green child that omits the required case still fails. Invalid paths must
  // be rejected before the cleanup journal can change again.
  await writeTests('test("different case", () => {});');
  const missing = await runLane(root, "baseline", 1, { result: "missing-case", selectors });
  assert.ok(missing.issues.some(({ code }) => code === "missing-expected-test"));
  assert.equal(cleanedFile(missing, path).nodeExitCode, 0);
  const before = await readFile(missing.state, "utf8");
  const invalidPaths = [
    "tests/integration/unknown.test.mjs",
    "tests/integration/../integration/first.test.mjs",
  ];
  for (const [index, invalid] of invalidPaths.entries()) {
    const run = await runLane(root, "baseline", 1, {
      result: `invalid-file-${index}`,
      selectors: ["--file", invalid],
    });
    assert.deepEqual(run.files, []);
    assert.ok(run.issues.some(({ code }) => code === "invalid-file-selection"));
    assert.equal(await readFile(run.state, "utf8"), before);
  }

  // Exercise switch-like names, regex punctuation and the 256-byte UTF-8 limit.
  // Leave the ordinary required name in the manifest for the refusal cases below.
  const names = ["--dry-run=preserves state", "literal [case].* /i", "é".repeat(128), required];
  await unlink(runnerArtifactPaths(root, "single").resultsPath);
  for (const [index, name] of names.entries()) {
    await writeCases(root, "single", path, [name, "unselected required case"]);
    await writeTests(`test(${JSON.stringify(name)}, () => {});
      test("unselected required case", () => { throw new Error("unselected case executed"); });`);
    const selector = name.startsWith("--") ? [`--test-name=${name}`] : ["--test-name", name];
    const run = await runLane(root, "single", 0, {
      result: name === required ? "single" : `literal-name-${index}`,
      selectors: [...selectors, ...selector],
    });
    assert.equal(run.summary.testName, name);
    assert.deepEqual(run.summary.counts, { passed: 1, failed: 0, skipped: 0, todo: 0, total: 1 });
    assert.deepEqual(outcomes(cleanedFile(run, path)), [[name, "passed"]]);
  }
  assert.ok(aggregateIssues(root, "single").includes("focused-lane-evidence"));

  const invalidNames = rejectedSelections();
  for (const [index, [issue, source, name = required]] of invalidNames.entries()) {
    await writeTests(source);
    const run = await runLane(root, "single", 1, {
      result: `invalid-name-${index}`,
      selectors: [...selectors, "--test-name", name],
    });
    assert.equal(run.summary.testName, name);
    assert.ok(
      run.issues.some(({ code }) => code === issue),
      `${source}\n${run.stderr}`,
    );
    if (issue === "invalid-test-selection") {
      assert.deepEqual(run.files, []);
    } else {
      cleanedFile(run, path);
    }
  }
});

// Node can match trimmed ancestry too. The runner requires one exact,
// standalone case, even when a descendant has the same name as the file.
// Use Node's entry argument to keep the same name through a symlinked temporary directory.
function rejectedSelections(): [issue: string, source: string, requested?: string][] {
  const exact = 'test("required case", () => {});';
  const padded = 'test(" required case ", () => {});';
  const child = 'test("required case", async (t) => { await t.test("descendant", () => {}); });';
  const fileNamedChild =
    'test("required case", async (t) => { await t.test(process.argv[1], () => {}); });';
  const suite = 'describe("required case", () => { test("descendant", () => {}); });';
  const fileNamedSuite =
    'describe("required case", () => { describe(process.argv[1], () => {}); });';
  return [
    ["invalid-test-selection", exact, "absent"],
    ["invalid-test-selection", 'test("unregistered", () => {});', "unregistered"],
    ["missing-expected-test", 'test("different case", () => {});'],
    ["unexpected-test-selection", padded],
    ["unexpected-test-selection", `${exact}\n${padded}`],
    ["unexpected-test-selection", `${exact}\n${exact}`],
    ["unexpected-skip", 'test.skip("required case", () => {});'],
    ["unexpected-skip", 'test.todo("required case");'],
    ["unsupported-test-selection", child],
    ["unsupported-test-selection", fileNamedChild],
    ["unsupported-test-selection", suite],
    ["unsupported-test-selection", fileNamedSuite],
  ];
}

function missingCase(name: string) {
  return { code: "missing-expected-test", name, message: `expected test did not run: ${name}` };
}

function unmetRequirement(name: string, status: "skipped" | "todo" = "skipped") {
  return {
    code: "expected-test-not-passed",
    name,
    status,
    message: `expected test did not pass: ${name}`,
  };
}

function skippedCase(name: string, status: "skipped" | "todo" = "skipped") {
  return {
    code: "unexpected-skip",
    name,
    status,
    message: `selected test did not run to completion: ${name}`,
  };
}

function skippedSuite(name: string) {
  return { ...skippedCase(name), message: `selected suite did not run its tests: ${name}` };
}

function assertCoordinate(value: unknown) {
  assert.ok(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function position(source: string, statement: string, token = statement) {
  const lines = source.split("\n");
  const index = lines.findIndex((line) => line.trim() === statement);
  const text = lines[index];
  assert.ok(text && text.includes(token), statement);
  return { line: index + 1, column: text.indexOf(token) + 1 };
}

function assertFailureLog(
  run: Run,
  path: string,
  ...expected: { name?: string; line: number; message?: string | undefined }[]
) {
  const prefix = `run-tests: failed ${path}:`;
  const failures = run.stderr.split("\n").filter((line) => line.startsWith(prefix));
  assert.equal(failures.length, expected.length, run.stderr);
  for (const [index, { name = path, line, message }] of expected.entries()) {
    const failure = failures[index];
    const label = `${prefix}${line} ${JSON.stringify(name)}`;
    if (message === undefined) {
      assert.equal(failure, label);
    } else {
      assert.ok(failure && failure.startsWith(`${label}: ${message}`), run.stderr);
      assert.ok(failure.includes("(at ") && failure.includes(`${path}:${line}:`), failure);
    }
  }
  return failures.join("\n");
}

function assertTruncatedFailure(run: Run, path: string, name: string, line: number) {
  const failure = assertFailureLog(run, path, { name, line, message: "ordinary detail" });
  assert.ok(failure.includes("... [truncated]"));
}

// Check the same attribution in the receipt and the job log. A local suite
// has real coordinates. An external suite must have no source at all.
function assertIssues(run: Run, path: string, expected: readonly RunnerIssue[]) {
  const issues = run.issues.map((issue) => {
    if (issue.source === undefined) {
      return issue;
    }
    const source = runnerRecord(issue.source, "suite source");
    assert.equal(source.file, path);
    assert.equal(source.nesting, 0);
    assertCoordinate(source.line);
    assertCoordinate(source.column);
    return { ...issue, source: "local" };
  });
  assert.deepEqual(
    issues,
    expected.map((issue) => ({ file: path, ...issue })),
  );
  assert.deepEqual(
    run.stderr.split("\n").filter((line) => line.startsWith("run-tests: issue ")),
    expected.map(({ code, message }) => `run-tests: issue ${code} ${path}: ${message}`),
  );
}

test("run fails missing expected tests, skipped expected tests, skips, todos, and missing required env", async (t) => {
  const root = await createRunnerFixture(t);
  const path = "tests/integration/skips.test.mjs";
  await checkRequiredInputs(root, path);

  // Both occurrences of a required name count. A skipped suite never
  // registers its child, so the suite itself must explain the refusal.
  const required = ["ordinary pass", "expected but skipped", "missing named case", "runtime skip"];
  await writeCases(root, "lane", path, required);
  // False options disable a directive. A runtime call sets it even with a falsy reason.
  const throwLine = 'throw new Error("ordinary detail " + "x".repeat(700) + " tail marker");';
  const source = `import test, { describe } from "node:test";
     test("ordinary pass", { skip: false, todo: false }, () => {});
     test("expected but skipped", { skip: "not allowed for expected" }, () => {});
     test("expected but skipped", () => {});
     test("unexpected skipped case", { skip: "missing prerequisite" }, () => {});
     test("todo case", { todo: "missing prerequisite" }, () => {});
     test("runtime skip", (t) => t.skip(false));
     test("runtime todo", (t) => t.todo(0));
     test("throwing todo", { todo: true }, () => {
       ${throwLine}
     });
     describe("skipped suite", { skip: "missing prerequisite" }, () => {
       test("hidden case", () => { throw new Error("must not run"); });
     });`;
  await writeFile(join(root, path), source);
  const run = await runLane(root, "lane", 1, { result: "case-policy" });
  const file = onlyFile(run, path);
  assert.equal(file.nodeExitCode, 0);
  assert.deepEqual(outcomes(file), [
    ["ordinary pass", "passed"],
    ["expected but skipped", "skipped"],
    ["expected but skipped", "passed"],
    ["unexpected skipped case", "skipped"],
    ["todo case", "todo"],
    ["runtime skip", "skipped"],
    ["runtime todo", "todo"],
    ["throwing todo", "todo"],
  ]);
  const tests = runnerNamedRows(file.tests, "ordinary cases");
  const ordinary = requireTestResult(tests, "ordinary pass");
  assert.equal(ordinary.skip, undefined);
  assert.equal(ordinary.todo, undefined);
  assert.notEqual(requireTestResult(tests, "runtime skip").skip, undefined);
  assert.notEqual(requireTestResult(tests, "runtime todo").todo, undefined);
  assertIssues(run, path, [
    unmetRequirement("expected but skipped"),
    missingCase("missing named case"),
    unmetRequirement("runtime skip"),
    skippedCase("expected but skipped"),
    skippedCase("unexpected skipped case"),
    skippedCase("todo case", "todo"),
    skippedCase("runtime skip"),
    skippedCase("runtime todo", "todo"),
    skippedCase("throwing todo", "todo"),
    { ...skippedSuite("skipped suite"), source: "local" },
  ]);
  assertTruncatedFailure(run, path, "throwing todo", position(source, throwLine).line);
  assert.ok(!run.stderr.includes("tail marker"));

  await checkFileNames(t);
  await checkUnlocatedDirectives(t);
  await checkExternalSources(t);
  await checkQuotedLocation(t);
  await checkDirectThrows(t);
  await checkRepeatedThrows(t);
  await checkOrdinaryFailure(t);
  await checkDiagnosticCapacity(t);
});

async function checkRequiredInputs(root: string, path: string) {
  const laneInput = "CI_RUNNER_REQUIRED_INPUT";
  const fileInput = "CI_RUNNER_FILE_INPUT";
  const value = "fixture-input";
  const cleared = { [laneInput]: undefined, [fileInput]: undefined };
  const file = { path, expectedTests: ["accepted input"] };
  for (const { scope, variable, definition } of [
    { scope: "lane", variable: laneInput, definition: { files: [file], requiredEnv: [laneInput] } },
    {
      scope: "file",
      variable: fileInput,
      definition: { files: [{ ...file, requiredEnv: [fileInput] }] },
    },
  ]) {
    // A top-level marker distinguishes refusal from a child that starts and fails.
    const marker = join(root, "state", `${scope}-child-started`);
    await writeFile(
      join(root, path),
      `import assert from "node:assert/strict";
       import { writeFileSync } from "node:fs";
       import test from "node:test";
       writeFileSync(${JSON.stringify(marker)}, "started\\n");
       test("accepted input", () => {
         assert.equal(process.env.${variable}, ${JSON.stringify(value)});
       });`,
    );
    await writeRunnerManifest(root, { lanes: { lane: definition } });
    const missing = await runLane(root, "lane", 1, { result: `${scope}-missing`, env: cleared });
    assert.deepEqual(
      missing.issues.map(({ code, env, lane }) => [code, env, lane]),
      [["missing-env", variable, "lane"]],
    );
    const refused = onlyFile(missing, path);
    assert.equal(refused.nodeExitCode, null);
    assert.deepEqual(refused.tests, []);
    await assert.rejects(readFile(marker, "utf8"), { code: "ENOENT" });

    // Supply only the missing variable to the same manifest and child.
    const supplied = await runLane(root, "lane", 0, {
      result: `${scope}-supplied`,
      env: { ...cleared, [variable]: value },
    });
    assert.deepEqual(supplied.issues, []);
    const accepted = onlyFile(supplied, path);
    assert.equal(accepted.nodeExitCode, 0);
    assert.deepEqual(outcomes(accepted), [["accepted input", "passed"]]);
    assert.equal(await readFile(marker, "utf8"), "started\n");
  }
}

const namedFile = "tests/integration/names.test.mjs";
const privateValue = "fixture-directive-canary";
const numericCanary = "82361497";
// Register the whole pair so the quoted line also fits the coordinate range.
const quotedLine = "419283";
const quotedSite = `${quotedLine}:7`;
const nestedMessage = "unlocated child detail";

type ExpectedCase = {
  status: "passed" | "skipped" | "todo";
  nameWasAbsolutePath?: true;
  skip?: true | string;
  todo?: true;
};

const pass = "test(relative, () => {});";
const passed: ExpectedCase = { status: "passed" };
const skipped: ExpectedCase = { status: "skipped", skip: true, nameWasAbsolutePath: true };
const todo: ExpectedCase = { status: "todo", todo: true, nameWasAbsolutePath: true };

function fileNamedIssue(path: string, status: "skipped" | "todo") {
  return { ...skippedCase(path, status), nameWasAbsolutePath: true };
}

const skipIssue = fileNamedIssue(namedFile, "skipped");
const todoIssue = fileNamedIssue(namedFile, "todo");

async function runNamedFile(
  root: string,
  exit: 0 | 1,
  source: string,
  expected: string[],
  env: NodeJS.ProcessEnv = {},
) {
  await writeCleanupFixture(root);
  await writeCases(root, "names", namedFile, expected);
  await writeFile(join(root, namedFile), source);
  const run = await runLane(root, "names", exit, { env });
  const file = cleanedFile(run, namedFile);
  assert.equal(file.status, exit === 0 ? "passed" : "failed");
  assert.equal(await readFile(run.state, "utf8"), `${namedFile}\n`);
  return { run, file };
}

async function runFileCase(
  root: string,
  declaration: string,
  rows: readonly ExpectedCase[],
  issues: readonly RunnerIssue[],
  { nodeExit = 0, missing = false }: { nodeExit?: 0 | 1; missing?: boolean } = {},
) {
  const expected = missing ? [namedFile, "absent"] : [namedFile];
  // Match Node's lexical file argument even when the temporary directory is a symlink.
  const source = `import test, { describe } from "node:test";
const absolute = ${JSON.stringify(join(root, namedFile))};
const relative = ${JSON.stringify(namedFile)};
const value = process.env.CI_RUNNER_FIXTURE_CREDENTIAL;
if (value !== ${JSON.stringify(privateValue)}) { throw new Error("missing fixture input"); }
const reason = absolute + " " + value;
${declaration}
`;
  // Keep Git inside the fixture without registering the temporary root alone
  // as a private value. That can mask the start of every long throw path.
  const ceilings = [fixtureGitEnv.GIT_CEILING_DIRECTORIES, join(root, "state")];
  const { run, file } = await runNamedFile(root, 1, source, expected, {
    GIT_CEILING_DIRECTORIES: ceilings.join(delimiter),
    CI_RUNNER_FIXTURE_CREDENTIAL: privateValue,
    CI_RUNNER_NUMERIC_CANARY: numericCanary,
    CI_RUNNER_QUOTED_SITE: quotedSite,
  });
  const tests = runnerNamedRows(file.tests, "reported cases");
  assert.equal(file.nodeExitCode, nodeExit, declaration);
  if (nodeExit === 0) {
    assert.ok(!Object.hasOwn(file, "fileFailure"));
  }

  // Only the diagnostics locator may print the checkout path.
  const output = run.receipt + jobOutput(run);
  assertHidden(output, "public output", [root, await realpath(root), privateValue, nestedMessage]);

  assert.equal(tests.length, rows.length, declaration);
  for (const [index, row] of rows.entries()) {
    const actual = tests[index];
    assert.ok(actual, declaration);
    assert.equal(actual.name, namedFile);
    assert.equal(actual.status, row.status);
    assert.equal(actual.nameWasAbsolutePath, row.nameWasAbsolutePath);
    assert.equal(actual.skip, row.skip);
    assert.equal(actual.todo, row.todo);
  }
  assert.deepEqual(run.summary.counts, {
    passed: rows.filter((row) => row.status === "passed").length,
    failed: 0,
    skipped: rows.filter((row) => row.status === "skipped").length,
    todo: rows.filter((row) => row.status === "todo").length,
    total: rows.length,
  });
  assertIssues(run, namedFile, missing ? [missingCase("absent"), ...issues] : issues);
  return { run, file, tests, source, output };
}

function diagnosticLocator(run: Run) {
  return `are in ${run.state}.diagnostics.json (artifact diagnostics-`;
}

function jobOutput(run: Run) {
  return run.stdout + run.stderr.replace(diagnosticLocator(run), "");
}

function assertHidden(text: string, channel: string, hidden: readonly string[]) {
  for (const value of hidden) {
    assert.ok(!text.includes(value), `${channel} exposed private fixture data`);
  }
}

async function readFailureReport(run: Run, hidden: string[] = []) {
  const text = await readFile(`${run.state}.diagnostics.json`, "utf8");
  assertHidden(text, "diagnostics", [privateValue, ...hidden]);
  const report = parseRunnerRecord(text, "diagnostics");
  return { report, failures: runnerRecords(report.failures, "file failures") };
}

async function readDiagnostics(run: Run, mode: "full" | "limited", ...hidden: string[]) {
  const limited = mode === "limited";
  const label = limited ? "failure diagnostics" : "whole failure messages, stacks and output tails";
  assert.ok(run.stderr.includes(`${label} ${diagnosticLocator(run)}`));
  const { failures } = await readFailureReport(run, hidden);
  const [failure] = failures;
  assert.ok(failure && failures.length === 1);
  assert.equal(failure.file, namedFile);
  assert.equal(failure.reason, "failed");
  assert.equal(failure.omittedTests, 0);
  assert.equal(failure.locationsOnly, limited ? true : undefined);
  return {
    tests: runnerNamedRows(failure.tests, "diagnostic failures"),
    output: runnerRecord(failure.output, "diagnostic output"),
  };
}

// A directive alone can fail a file. Its new report must not copy any
// free-form text from the error, stack or child output.
async function assertLimitedDetails(
  run: Run,
  expected: readonly { name: string; file?: string; line?: number; column?: number }[],
  omittedLines: number,
  hidden: string[],
) {
  const physical = await realpath(run.root);
  const { tests, output } = await readDiagnostics(run, "limited", run.root, physical, ...hidden);
  assert.deepEqual(tests, expected);
  assert.deepEqual(output, { lines: [], omittedLines });
}

function savedMessage(row: unknown, { name, line }: { name: string; line: number }) {
  const detail = runnerRecord(row, "saved failure");
  assert.equal(detail.name, name);
  assert.equal(detail.line, line);
  assert.ok(runnerText(detail.stack, "saved stack").includes(`${namedFile}:${line}:`));
  return runnerText(detail.message, "saved message");
}

function assertUnattributed(row: Record<string, unknown>) {
  assert.equal(row.file, undefined);
  assert.equal(row.line, undefined);
  assert.equal(row.column, undefined);
  assert.equal(row.error, undefined);
}

async function checkExternalSources(t: TestContext) {
  // Following the symlink before '..' reaches the external helper. Lexical
  // normalization would incorrectly identify the unrelated in-tree file.
  const external = await temporaryDirectory(t, "ci-runner-source-");
  await mkdir(join(external, "deep"));
  const direct = join(external, `helper-${privateValue}.mjs`);
  const declarations = `describe("external skipped suite", { skip: true }, () => {});
    test(absolute, { skip: reason }, () => {});
    test(absolute, { todo: reason }, () => { throw new Error("external failure"); });`;
  await writeFile(join(external, "helper.mjs"), declarations);
  await writeFile(direct, declarations);
  for (const spelling of ["absolute", "relative", "direct"] as const) {
    const root = await createRunnerFixture(t);
    await symlink(join(external, "deep"), join(root, "link"), "dir");
    await writeFile(join(root, "helper.mjs"), "// Unrelated local helper.\n");
    const relative = "link/../helper.mjs";
    const filenames = { absolute: `${root}/${relative}`, relative, direct };
    const { run, tests, output } = await runFileCase(
      root,
      `import { readFileSync } from "node:fs";
       import { runInNewContext } from "node:vm";
       ${pass}
       const filename = ${JSON.stringify(filenames[spelling])};
       const context = { test, describe, absolute, reason, Error };
       runInNewContext(readFileSync(filename, "utf8"), context, { filename });`,
      [passed, skipped, todo],
      [skipIssue, todoIssue, skippedSuite("external skipped suite")],
    );
    // The entry labels the refusal. Neither it nor the helper supplies a public throw site.
    assert.doesNotMatch(output, /helper(?:-|\.mjs)/);
    tests.slice(1).forEach(assertUnattributed);
    assert.equal((await readDiagnostics(run, "full")).tests[0]?.message, "external failure");
  }
}

// Only a claimed lane success reaches aggregate's file checks. Start each
// altered receipt from the original, retaining the real case rows.
async function rejectSuccess(run: Run, status: "passed" | "failed", ...codes: string[]) {
  await writeJson(run.resultsPath, {
    ...run.summary,
    status: "passed",
    exitCode: 0,
    files: run.files.map((file) => ({ ...file, status })),
  });
  assert.deepEqual(aggregateIssues(run.root, "names"), codes);
}

// Each signal must disprove success on its own, even when the other two are absent.
async function rejectSkipEvidence(run: Run, keep: "lane" | "file" | "row") {
  const summary = keep === "lane" ? run.summary : { ...run.summary, issues: [] };
  const files = keep === "file" ? run.files : run.files.map((file) => ({ ...file, issues: [] }));
  await rejectSuccess({ ...run, summary, files }, "passed", "invalid-test-evidence");
}

async function rejectMarkedSuccess(run: Run) {
  await rejectSuccess(run, "failed", "lane-file-failed");
  await rejectSuccess(run, "passed", "invalid-test-evidence");
}

async function checkFileNames(t: TestContext) {
  const check = async (declaration: string, rows: ExpectedCase[], issues: RunnerIssue[]) =>
    runFileCase(await createRunnerFixture(t), declaration, rows, issues);

  const suite = await check(
    `${pass}
    describe(absolute, { skip: reason }, () => {
      test("hidden case", () => { throw new Error("skipped suite child ran"); });
    });`,
    [passed],
    [{ ...skippedSuite(namedFile), source: "local" }],
  );

  await rejectSkipEvidence(suite.run, "file");

  const checkMarked = async (statement: string, row: ExpectedCase, issue: RunnerIssue) => {
    const { run } = await check(`${pass}\n${statement}`, [passed, row], [issue]);
    await rejectMarkedSuccess(run);
    return run;
  };

  // Both names display identically. Only a literal relative skip defeats the required pass.
  await checkMarked("test(absolute, { skip: reason }, () => {});", skipped, skipIssue);
  const duplicate = await check(
    `${pass}\ntest(relative, { skip: "ordinary reason" }, () => {});`,
    [passed, { status: "skipped", skip: "ordinary reason" }],
    [unmetRequirement(namedFile), skippedCase(namedFile)],
  );
  await rejectSuccess(duplicate.run, "failed", "lane-file-failed", "expected-test-not-passed");
  await rejectSuccess(duplicate.run, "passed", "expected-test-not-passed");

  await check("test(absolute, { skip: reason });", [skipped], [missingCase(namedFile), skipIssue]);

  // A marked TODO also contradicts success when the manifest requires no names.
  const pending = await checkMarked("test(absolute, { todo: reason });", todo, todoIssue);
  await writeCases(pending.root, "names", namedFile);
  await rejectSkipEvidence(pending, "row");

  // Bound Promise callbacks leave Node without declaration coordinates. Skip wins
  // when both directives apply. Neither surface can attribute the nested throw.
  const nested = await check(
    `test(relative, async (t) => {
      await Promise.resolve().then(t.test.bind(t, absolute, { skip: reason, todo: true }, () => {}));
      await Promise.resolve().then(t.test.bind(t, absolute, { todo: reason }, () => {
        throw new Error(${JSON.stringify(nestedMessage)});
      }));
    });`,
    [skipped, todo, passed],
    [skipIssue, todoIssue],
  );
  assertCoordinate(nested.tests[2]?.line);
  nested.tests.slice(0, 2).forEach(assertUnattributed);
  await assertLimitedDetails(nested.run, [{ name: "(file)" }], 0, [nestedMessage]);
}

async function checkUnlocatedDirectives(t: TestContext) {
  // Bound callbacks omit declaration coordinates. Only the parent counts, even
  // when a child shares its name or matches another required name.
  const parent = (children: string[]) => {
    const calls = children.map((body) => `await Promise.resolve().then(t.test.bind(t, ${body}));`);
    return `test(relative, async (t) => {
    ${calls.join("\n    ")}
  });`;
  };
  const unlocated = (status: "skipped" | "todo") => ({
    code: "unexpected-skip",
    status,
    message: `Test without a declaration line has status ${status}`,
  });
  const skip = unlocated("skipped");
  const check = async (
    children: string[],
    issues: RunnerIssue[],
    options: { missing?: boolean } = {},
  ) => runFileCase(await createRunnerFixture(t), parent(children), [passed], issues, options);

  const literal = await check(["relative, { skip: reason, todo: true }, () => {}"], [skip]);
  assert.deepEqual(aggregateIssues(literal.run.root, "names"), ["lane-failed"]);
  // No row represents this child. The issue still contradicts a passing receipt.
  await rejectSkipEvidence(literal.run, "lane");
  await assert.rejects(access(`${literal.run.state}.diagnostics.json`), { code: "ENOENT" });

  const pending = await check(
    [
      '"private skipped child", { skip: reason }, () => {}',
      `"private child " + absolute, { todo: "private reason " + reason }, () => {
      console.log("private output");
      throw new Error(${JSON.stringify(nestedMessage)});
    }`,
    ],
    [skip, unlocated("todo")],
  );
  const hidden = [
    "private skipped child",
    "private child",
    "private reason",
    "private output",
    nestedMessage,
  ];
  assertHidden(pending.output, "public output", hidden);
  await assertLimitedDetails(pending.run, [{ name: "(test)" }], 1, hidden);

  await check(['"absent", { skip: true }, () => {}'], [skip], { missing: true });

  const source = `import test from "node:test";
     const relative = ${JSON.stringify(namedFile)};
     ${parent(['"secondary", {}, () => {}'])}`;
  const { file } = await runNamedFile(await createRunnerFixture(t), 0, source, [namedFile]);
  assert.deepEqual(outcomes(file), [[namedFile, "passed"]]);
}

async function linkedCheckout(t: TestContext, name = "checkout") {
  const alias = join(await temporaryDirectory(t, "ci-runner-link-"), name);
  await symlink(await createRunnerFixture(t), alias, "dir");
  return alias;
}

const todoStart = "test(absolute, { todo: true }, () => {";
const skipStart = "test(absolute, (t) => { t.skip(reason);";
const firstThrow = 'throw new Error("deliberate failure " + value);';
const mask = "[env:CI_RUNNER_FIXTURE_CREDENTIAL]";
const firstMessage = `deliberate failure ${mask}`;

// The case points to the declaration. Only the error points to the throw.
function declaredCase(row: unknown, source: string, start: string) {
  const testCase = runnerRecord(row, "file-named case");
  const { file, line, column } = testCase;
  assert.deepEqual({ file, line, column }, { file: namedFile, ...position(source, start) });
  return testCase;
}

function assertFileThrow(
  row: unknown,
  source: string,
  start: string,
  statement: string,
  message?: string,
) {
  const { error } = declaredCase(row, source, start);
  const location = { file: namedFile, ...position(source, statement, "new Error") };
  if (message === undefined) {
    assert.deepEqual(error, { location });
  } else {
    const detail = runnerRecord(error, "directive failure");
    assert.deepEqual(detail.location, location);
    assert.equal(detail.message, message);
    assert.ok(runnerText(detail.frame, "throw frame").includes(`${namedFile}:${location.line}:`));
  }
  return { name: "(file)", ...location };
}

// A commit hash or duration can contain the same digits as the quoted line.
function assertNoQuotedLine(run: Run, line: string) {
  const evidence = JSON.stringify(
    { tests: run.files[0]?.tests, issues: run.issues },
    (key, value: unknown) =>
      key === "durationMs" && typeof value === "number" ? undefined : value,
  );
  assertHidden(evidence, "reported cases and issues", [line]);
  assertHidden(jobOutput(run), "job log", [line]);
}

async function checkQuotedLocation(t: TestContext) {
  // The diagnostic locator can contain the same digits as a quoted line.
  const checkout = `checkout-${quotedLine}`;
  const runQuoted = async (declaration: string, missing = false) =>
    runFileCase(await linkedCheckout(t, checkout), declaration, [passed, todo], [todoIssue], {
      missing,
    });
  const start = `${pass}
if (process.env.CI_RUNNER_NUMERIC_CANARY !== "${numericCanary}") { throw new Error("missing number"); }
${todoStart}`;

  // Node preserves the Error message separately, so the real frame remains usable.
  const statement =
    'throw new Error(import.meta.filename + ":" + process.env.CI_RUNNER_NUMERIC_CANARY + ":2");';
  const ordinary = await runQuoted(`${start}\n${statement}\n});`);
  const site = assertFileThrow(ordinary.tests[1], ordinary.source, todoStart, statement);
  assertNoQuotedLine(ordinary.run, numericCanary);
  assertFailureLog(ordinary.run, namedFile, { line: site.line });
  await assertLimitedDetails(ordinary.run, [site], 0, [`:${numericCanary}`]);

  // Node can send only the DOMException stack. Its message quotes an exact
  // entry frame, so keep the declaration without claiming a throw site.
  const timeout = 'throw new DOMException(message, "TimeoutError");';
  const declaration = `${start}
if (process.env.CI_RUNNER_QUOTED_SITE !== "${quotedSite}") { throw new Error("missing site"); }
console.log("quoted output");
const message = "previous failure\\n    at quoted (" + import.meta.url + ":" +
  process.env.CI_RUNNER_QUOTED_SITE + ")";
${timeout}
});`;
  const hidden = ["previous failure", "quoted output"];
  for (const missing of [false, true]) {
    const { run, tests, source, output } = await runQuoted(declaration, missing);
    assert.equal(declaredCase(tests[1], source, todoStart).error, undefined);
    assertNoQuotedLine(run, quotedLine);
    assertHidden(output, "public output", hidden);
    // The file timing line is still required. No case failure should follow it.
    const failures = run.stderr.split("\n").filter((line) => line.startsWith("run-tests: failed "));
    assert.equal(failures.length, 1, run.stderr);
    assert.ok(failures[0]?.startsWith(`run-tests: failed ${namedFile} `));
    if (!missing) {
      await assertLimitedDetails(run, [{ name: "(file)" }], 1, [`:${quotedLine}`, ...hidden]);
      continue;
    }

    // The missing requirement permits the original masked stack and output.
    // Neither the quote nor the declaration belongs in the saved throw line.
    const details = await readDiagnostics(run, "full", `:${quotedLine}`);
    const stack = runnerText(details.tests[0]?.stack, "saved stack");
    assert.deepEqual(details.tests, [
      { name: "(file)", message: "TimeoutError: previous failure", stack },
    ]);
    const physical = pathToFileURL(await realpath(run.root)).href;
    assertHidden(stack.replaceAll(`${physical}/`, ""), "saved stack", [quotedLine]);
    assert.ok(stack.includes(`${namedFile}:[env:CI_RUNNER_QUOTED_SITE])`));
    const { line, column } = position(source, timeout, "new DOMException");
    assert.ok(stack.includes(`${namedFile}:${line}:${column}`));
    assert.deepEqual(details.output, { lines: ["stdout: quoted output"], omittedLines: 0 });
  }
}

async function checkRepeatedThrows(t: TestContext) {
  // Keep the final marker on the same pipe as the lines that precede it.
  const writes = 'process.stdout.write("private output\\n".repeat(401) + "last line\\n");';
  const secondStart = "test(absolute, { todo: true }, function second() {";
  const secondThrow =
    'throw new Error("second detail " + "x".repeat(700) + " " + reason + " saved ending");';
  const firstCase = [todoStart, writes, firstThrow, "});"].join("\n");
  const secondCase = [secondStart, secondThrow, "});"].join("\n");
  const declaration = [pass, firstCase, secondCase].join("\n");
  const hidden = ["second detail", "saved ending", "private output", "last line"];
  const allHidden = [...hidden, "deliberate failure"];

  // Only the first failure matching both the file argument and its source
  // already had a public message. A linked checkout has a different source.
  for (const { linked, missing } of [
    { linked: false, missing: false },
    { linked: true, missing: false },
    { linked: true, missing: true },
  ]) {
    const root = linked ? await linkedCheckout(t) : await realpath(await createRunnerFixture(t));
    const { run, tests, source, output } = await runFileCase(
      root,
      declaration,
      [passed, todo, todo],
      [todoIssue, todoIssue],
      { missing },
    );
    assertHidden(output, "public output", linked ? allHidden : hidden);
    const message = linked ? undefined : firstMessage;
    const first = assertFileThrow(tests[1], source, todoStart, firstThrow, message);
    const second = assertFileThrow(tests[2], source, secondStart, secondThrow);
    assertFailureLog(run, namedFile, { line: first.line, message }, { line: second.line });
    if (!missing) {
      // Count the two lines already evicted from the 400-line reporter tail too.
      await assertLimitedDetails(run, [first, second], 402, allHidden);
      continue;
    }

    // A missing requirement already failed this same child. Preserve both
    // full messages, including the masked ending beyond the public cutoff.
    const details = await readDiagnostics(run, "full");
    assert.equal(details.tests.length, 2);
    assert.equal(savedMessage(details.tests[0], first), firstMessage);
    const saved = savedMessage(details.tests[1], second);
    assert.ok(saved.startsWith(`second detail ${"x".repeat(700)} `));
    assert.ok(saved.endsWith(` ${mask} saved ending`));
    assert.deepEqual(details.output, {
      lines: [...Array<string>(399).fill("stdout: private output"), "stdout: last line"],
      omittedLines: 2,
    });
  }
}

async function checkDirectThrows(t: TestContext) {
  const lateThrow = 'setImmediate(() => { throw new Error("late wrapper detail"); });';
  for (const { start, row, issue, late } of [
    { start: todoStart, row: todo, issue: todoIssue },
    { start: skipStart, row: skipped, issue: skipIssue },
    { start: todoStart, row: todo, issue: todoIssue, late: true },
  ]) {
    const root = await realpath(await createRunnerFixture(t));
    const declaration = [pass, start, firstThrow, "});", late ? lateThrow : ""].join("\n");
    const { run, file, tests, source, output } = await runFileCase(
      root,
      declaration,
      [passed, row],
      [issue],
      { nodeExit: late ? 1 : 0 },
    );
    const site = assertFileThrow(tests[1], source, start, firstThrow, firstMessage);
    assertFailureLog(run, namedFile, { line: site.line, message: firstMessage });
    if (!late) {
      await assertLimitedDetails(run, [site], 0, ["deliberate failure"]);
      await rejectMarkedSuccess(run);
      continue;
    }

    // Independent late activity already failed the file. Keep full details and
    // its separate failure category even without a second failing test event.
    assert.deepEqual(file.fileFailure, { diagnosticKind: "post-test-async-activity" });
    assert.ok(!output.includes("late wrapper detail"));
    const details = await readDiagnostics(run, "full", root);
    assert.equal(details.tests.length, 1);
    assert.equal(savedMessage(details.tests[0], site), firstMessage);
    const lines = details.output.lines;
    assert.ok(
      Array.isArray(lines) &&
        lines.some((entry) => typeof entry === "string" && entry.includes("late wrapper detail")),
    );
  }
}

async function checkOrdinaryFailure(t: TestContext) {
  // With an optional TODO, this file used to pass. Requiring that same test
  // already failed the file, even with Node exit zero. An ordinary failure
  // also saved full details. Only the first run needs the limited report.
  const statement = 'throw new Error("ordinary detail " + "x".repeat(700) + " saved ending");';
  const pendingIssue = skippedCase("ordinary", "todo");
  const requiredIssues = [unmetRequirement("ordinary", "todo"), pendingIssue];
  for (const { pending, expected, issues, limited } of [
    { pending: true, expected: [], issues: [pendingIssue], limited: true },
    { pending: true, expected: ["ordinary"], issues: requiredIssues, limited: false },
    { pending: false, expected: [], issues: [], limited: false },
  ]) {
    const root = await createRunnerFixture(t);
    const source = `import test from "node:test";
test("ordinary", { todo: ${pending} }, () => {
  console.error("ordinary output");
  ${statement}
});`;
    const { run, file } = await runNamedFile(root, 1, source, expected);
    assert.equal(file.nodeExitCode, pending ? 0 : 1);
    assert.deepEqual(outcomes(file), [["ordinary", pending ? "todo" : "failed"]]);
    assertIssues(run, namedFile, issues);
    const site = position(source, statement, "new Error");
    assertTruncatedFailure(run, namedFile, "ordinary", site.line);
    const hidden = ["saved ending", "ordinary output"];
    assertHidden(run.receipt + run.stdout + run.stderr, "public output", hidden);
    if (limited) {
      await assertLimitedDetails(run, [{ name: "(test)", file: namedFile, ...site }], 1, hidden);
      continue;
    }
    const details = await readDiagnostics(run, "full");
    const detail = requireTestResult(details.tests, "ordinary");
    assert.equal(
      savedMessage(detail, { name: "ordinary", line: site.line }),
      `ordinary detail ${"x".repeat(700)} saved ending`,
    );
    assert.deepEqual(details.output, { lines: ["stderr: ordinary output"], omittedLines: 0 });
  }
}

async function checkDiagnosticCapacity(t: TestContext) {
  const root = await realpath(await createRunnerFixture(t));
  await writeCleanupFixture(root);

  // Only two files have a literal pass. The other seven already failed for
  // lack of literal cases, even with no required names.
  const header = 'import test from "node:test";\nconst absolute = import.meta.filename;';
  const literal = 'test("literal", () => {});';
  const statements = Array.from({ length: 21 }, (_, i) => `throw new Error("location ${i}");`);
  const limited = [
    header,
    literal,
    ...statements.map((statement) => `${todoStart}\n${statement}\n});`),
  ].join("\n");
  const single = `${todoStart}\nthrow new Error("full detail");\n});`;
  const early = "tests/integration/early.test.mjs";
  const later = Array.from({ length: 6 }, (_, i) => `tests/integration/full-${i}.test.mjs`);
  const displaced = "tests/integration/displaced.test.mjs";
  await writeFile(join(root, namedFile), limited);
  await writeFile(join(root, displaced), [header, literal, single].join("\n"));
  for (const path of [early, ...later]) {
    await writeFile(join(root, path), `${header}\n${single}`);
  }
  const paths = [early, namedFile, displaced, ...later];
  const files = paths.map((path) => ({ path }));
  await writeRunnerManifest(root, { lanes: { capacity: { files } } });
  const run = await runLane(root, "capacity", 1);

  // The receipt is in manifest order even for parallel runs. Cleanup records execution order.
  assert.equal(run.summary.fileConcurrency, 1);
  assert.equal(await readFile(run.state, "utf8"), `${paths.join("\n")}\n`);
  assert.deepEqual(
    run.files.map(({ path }) => path),
    paths,
  );
  for (const file of run.files) {
    assert.equal(file.status, "failed");
    assert.equal(file.nodeExitCode, 0);
    assert.deepEqual(file.cleanup, { status: "passed" });
  }
  const last = run.files.at(-1);
  assert.ok(last);
  const lastPath = runnerText(last.path, "last file");
  assert.deepEqual(last.issues, [{ file: lastPath, ...fileNamedIssue(lastPath, "todo") }]);
  assert.deepEqual(outcomes(last), [[lastPath, "todo"]]);
  assert.equal(runnerNamedRows(last.tests, "last case")[0]?.nameWasAbsolutePath, true);

  // The ninth file displaces the later location record. The first and last
  // records both have full detail, but the locator must describe a mixed report.
  assert.ok(run.stderr.includes(`failure diagnostics ${diagnosticLocator(run)}`), run.stderr);
  assert.doesNotMatch(run.stderr, /whole failure messages, stacks and output tails/);
  const { report, failures } = await readFailureReport(run);
  assert.equal(report.omittedFailureFiles, 1);
  assert.deepEqual(
    failures.map(({ file }) => file),
    [early, namedFile, ...later],
  );
  const locations = failures[1];
  assert.ok(locations);
  assert.equal(locations.locationsOnly, true);
  assert.equal(locations.omittedTests, 1);
  assert.deepEqual(
    locations.tests,
    statements.slice(0, 20).map((statement) => ({
      name: "(file)",
      file: namedFile,
      ...position(limited, statement, "new Error"),
    })),
  );
  for (const failure of failures.filter(({ file }) => file !== namedFile)) {
    assert.equal(failure.locationsOnly, undefined);
    const detail = requireTestResult(runnerNamedRows(failure.tests, "full failures"), "(file)");
    assert.equal(detail.message, "full detail");
    const path = runnerText(failure.file, "full file");
    assert.ok(runnerText(detail.stack, "full stack").includes(`${path}:`));
  }
}
