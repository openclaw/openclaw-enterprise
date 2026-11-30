import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { failureSecrets, redactFailure } from "./failure-redaction.ts";
import { exercisedAssertionFailures, recordsCoverage } from "./full-integration-coverage.ts";
import {
  credentialReplacementCase,
  credentialReplacementDiagnostic,
  openShellReplacementCheckpoints,
  upstreamOutageCase,
} from "./openshell-progress.mjs";
import {
  failureDetails,
  optionalReporterField,
  reporterField,
} from "./runner-failure-diagnostics.ts";
import { absoluteInputPath, issue, repoRelativePath } from "./runner-inputs.ts";
import { isRecord } from "./records.ts";
import { nativeFirstAgentProofDiagnostic } from "./reporter.ts";

// Only the split failure notice consumes this value; symbols stay out of result JSON.
export const splitCaseFailure = Symbol("failed declared split case");

const nativeRedeploymentCase =
  "staged native OpenClaw redeployment resumes the same session with retained files and required-worker execution";
const nativeFirstAgentComposeEntry = "tests/integration/local-first-agent-openshell-real.test.mjs";
const nativeFirstAgentWrappers = new Set([
  nativeFirstAgentComposeEntry,
  "tests/integration/local-first-agent-openshell-k3d-real.test.mjs",
]);

type TerminalEvent = Parameters<typeof exercisedAssertionFailures>[1][number] & {
  data: Record<string, unknown>;
};

type TestStatus = "passed" | "failed" | "skipped" | "todo";
type TestCase = {
  name: unknown;
  status: TestStatus;
  nameWasAbsolutePath?: true;
  assertionFailure?: true;
  file: string;
  line: unknown;
  column: unknown;
  skip: unknown;
  todo: unknown;
  error: unknown;
  durationMs: unknown;
};

type SuiteSource = {
  file: string;
  line?: number;
  column?: number;
  nesting?: number;
};
type Issue = ReturnType<typeof issue>;
type OpenShellReplacement = {
  checkpoint: (typeof openShellReplacementCheckpoints)[number];
  outcome: "failed" | "unfinished";
};
export type FileEvidence = {
  details?: NonNullable<ReturnType<typeof failureDetails>> | undefined;
  fileFailure?: { error: unknown; diagnosticKind?: "post-test-async-activity" };
  measurements: unknown[];
  unfinishedStage?: "installation" | "replacement" | undefined;
  openShellReplacement?: OpenShellReplacement | undefined;
  [splitCaseFailure]?:
    | ReturnType<typeof nativeFirstAgentProofDiagnostic>
    | ReturnType<typeof credentialReplacementDiagnostic>;
  testRunExercised: boolean;
  tests: TestCase[];
  skippedSuites: { name: unknown; source: SuiteSource | undefined }[];
};

function suiteSource(root: string, data: Record<string, unknown>): SuiteSource | undefined {
  if (typeof data.file !== "string" || data.file.length === 0) {
    return undefined;
  }
  try {
    // Normalizing '..' before resolving a symlink can identify a different file.
    const rawPath = data.file.startsWith("file://") ? decodeURIComponent(data.file) : data.file;
    if (rawPath.split(/[/\\]/).includes("..")) {
      return undefined;
    }
    const path = absoluteInputPath(root, data.file);
    const file = repoRelativePath(root, path);
    const actual = relative(realpathSync(root), realpathSync(path));
    if (
      !file ||
      file === ".." ||
      file.startsWith("../") ||
      isAbsolute(file) ||
      actual === ".." ||
      actual.startsWith(`..${sep}`) ||
      isAbsolute(actual) ||
      !statSync(path).isFile()
    ) {
      return undefined;
    }
    const source: SuiteSource = { file };
    for (const key of ["line", "column", "nesting"] as const) {
      const coordinate = data[key];
      if (
        typeof coordinate === "number" &&
        Number.isSafeInteger(coordinate) &&
        coordinate >= (key === "nesting" ? 0 : 1)
      ) {
        source[key] = coordinate;
      }
    }
    return source;
  } catch {
    return undefined;
  }
}

function parseReporter(stdout: string, timedOut: boolean): unknown[] {
  const events: unknown[] = [];
  const lines = stdout.split("\n");
  if (timedOut) {
    lines.pop();
  }
  for (const line of lines) {
    if (line.length > 0) {
      events.push(JSON.parse(line));
    }
  }
  return events;
}

const upstreamStages = ["installation", "exposure-auth", "initial-model", "replacement"];
const upstreamReplacementPrefix = [
  ...upstreamStages.slice(0, -1).flatMap((stage) => [`${stage}:started`, `${stage}:passed`]),
  "replacement:started",
];

// An unfinished start is useful only if the earlier operations finished in order
// and the independent terminal diagnostics agree with that sequence.
function upstreamUnfinishedStage(events: readonly unknown[], measurements: readonly unknown[]) {
  const phases = ["installation", "exposure-auth", "gateway-turns", "pod-replacement"];
  let index = 0;
  let started = false;
  for (const event of events) {
    if (reporterField(event, "type") !== "test:progress") {
      continue;
    }
    const data = reporterField(event, "data");
    const kind = reporterField(data, "kind");
    if (kind === "openshell-stage-failure") {
      return undefined;
    }
    if (kind !== "openshell-stage") {
      continue;
    }
    if (
      reporterField(data, "stage") !== upstreamStages[index] ||
      reporterField(data, "outcome") !== (started ? "passed" : "started")
    ) {
      return undefined;
    }
    if (started) {
      index += 1;
    }
    started = !started;
  }
  const stage = upstreamStages[index];
  if (!started || (stage !== "installation" && stage !== "replacement")) {
    return undefined;
  }
  const previous = new Map<string, number>();
  for (const measurement of measurements) {
    const kind = reporterField(measurement, "kind");
    // Only these two streams establish completion of earlier operations. A
    // gateway failure or another diagnostic cannot corroborate this prefix.
    if (kind !== "openshell-stage" && kind !== "openshell-sandbox-phase") {
      return undefined;
    }
    const names = kind === "openshell-stage" ? upstreamStages : phases;
    const measuredStage = reporterField(measurement, "stage");
    const position = typeof measuredStage === "string" ? names.indexOf(measuredStage) : -1;
    if (
      reporterField(measurement, "outcome") !== "passed" ||
      position <= (previous.get(kind) ?? -1) ||
      position >= index
    ) {
      return undefined;
    }
    previous.set(kind, position);
  }
  return stage;
}

// Attribute progress through the selected terminal event. Node can deliver
// independent measurements after a failed case.
function upstreamReplacement(
  events: readonly unknown[],
  measurements: readonly unknown[],
  cutoff: unknown,
  outcome: OpenShellReplacement["outcome"],
): OpenShellReplacement | undefined {
  const progress: unknown[] = [];
  let afterCutoff = false;
  for (const event of events) {
    if (event === cutoff) {
      afterCutoff = true;
    }
    if (reporterField(event, "type") !== "test:progress") {
      continue;
    }
    const data = reporterField(event, "data");
    const kind = reporterField(data, "kind");
    if (kind !== "openshell-stage" && kind !== "openshell-replacement-checkpoint") {
      continue;
    }
    if (afterCutoff) {
      return undefined;
    }
    progress.push(
      kind === "openshell-stage"
        ? `${reporterField(data, "stage")}:${reporterField(data, "outcome")}`
        : reporterField(data, "checkpoint"),
    );
  }

  if (outcome === "failed") {
    const replacement = measurements.filter(
      (entry) =>
        optionalReporterField(entry, "kind") === "openshell-stage" &&
        reporterField(entry, "stage") === "replacement",
    );
    if (
      progress.pop() !== "replacement:failed" ||
      replacement.length !== 1 ||
      reporterField(replacement[0], "outcome") !== "failed"
    ) {
      return undefined;
    }
  }
  if (!upstreamReplacementPrefix.every((step, index) => progress[index] === step)) {
    return undefined;
  }
  const checkpoints = progress.slice(upstreamReplacementPrefix.length);
  const checkpoint = openShellReplacementCheckpoints[checkpoints.length - 1];
  if (
    checkpoint === undefined ||
    !checkpoints.every((step, index) => step === openShellReplacementCheckpoints[index])
  ) {
    return undefined;
  }
  return { checkpoint, outcome };
}

function isTodo(flag: unknown): boolean {
  return flag === true || typeof flag === "string";
}

function isTerminalEvent(event: unknown, absolutePath: string): event is TerminalEvent {
  const type = reporterField(event, "type");
  if (type !== "test:pass" && type !== "test:fail") {
    return false;
  }
  const data = reporterField(event, "data");
  if (!isRecord(data)) {
    return false;
  }
  // Node also uses the file path as a wrapper name, but a TODO can emit either pass or fail.
  const skippedCase = isTodo(data.todo) || (type === "test:pass" && data.skip !== undefined);
  return (
    data.testType === "suite" ||
    (Number.isInteger(data.line) && (data.name !== absolutePath || skippedCase))
  );
}

function testStatus(event: TerminalEvent): TestStatus {
  if (event.type === "test:fail") {
    return isTodo(event.data.todo) ? "todo" : "failed";
  }
  if (event.data.skip !== undefined) {
    return "skipped";
  }
  if (event.data.todo !== undefined) {
    return "todo";
  }
  return "passed";
}

function assertionFailures(
  events: readonly unknown[],
  terminalEvents: readonly TerminalEvent[],
  exitCode: number | null,
) {
  const summaries = events
    .filter((event) => reporterField(event, "type") === "test:summary")
    .map((event) => reporterField(event, "data"));
  const [counts] = summaries;
  if (summaries.length !== 1 || !isRecord(counts)) {
    return undefined;
  }
  const { tests, passed, failed, cancelled, skipped, todo, suites } = counts;
  if (
    typeof tests !== "number" ||
    typeof passed !== "number" ||
    typeof failed !== "number" ||
    typeof cancelled !== "number" ||
    typeof skipped !== "number" ||
    typeof todo !== "number" ||
    typeof suites !== "number"
  ) {
    return undefined;
  }
  // The helper returns the same terminal event objects it was given.
  return exercisedAssertionFailures(
    [{ tests, passed, failed, cancelled, skipped, todo, suites }],
    terminalEvents,
    exitCode,
  );
}

export function readFileEvidence(
  output: {
    stdout: string;
    status: number | null;
    signal: NodeJS.Signals | null;
    error?: { code?: string | undefined } | undefined;
  },
  context: {
    root: string;
    absolutePath: string;
    relativePath: string;
    laneName: string;
    expectedTests: readonly string[];
    env: NodeJS.ProcessEnv;
    focused: boolean;
  },
  evidence: FileEvidence,
  issues: Issue[],
): void {
  const { root, absolutePath, relativePath, laneName, expectedTests, env, focused } = context;
  const events = parseReporter(output.stdout, output.error?.code === "ETIMEDOUT");
  if (
    focused &&
    events.some((event) => {
      const type = reporterField(event, "type");
      if (type !== "test:pass" && type !== "test:fail") {
        return false;
      }
      const data = reporterField(event, "data");
      return (
        optionalReporterField(data, "testType") === "suite" ||
        Number(optionalReporterField(data, "nesting")) > 0
      );
    })
  ) {
    // Flat required names cannot establish which absent descendants belong
    // to a selected ancestor. Nested coverage still requires the whole file.
    issues.push(
      issue(
        "unsupported-test-selection",
        "--test-name supports only standalone top-level test cases; run the whole file for suites or subtests",
        { file: relativePath },
      ),
    );
  }

  // The job env holds OCC_TEST_* values the child never got; the child env
  // holds prepared values (database URLs) the job never had. Redact both.
  const secrets = failureSecrets([process.env, env]);
  const failureError = (error: unknown) => redactFailure(error, secrets, root);
  evidence.details = failureDetails(events, absolutePath, secrets, root);
  const rootFailure = events.find((event) => {
    if (reporterField(event, "type") !== "test:fail") {
      return false;
    }
    const data = reporterField(event, "data");
    return (
      optionalReporterField(data, "file") === absolutePath &&
      reporterField(data, "name") === absolutePath &&
      !isTodo(optionalReporterField(data, "todo"))
    );
  });
  if (rootFailure) {
    evidence.fileFailure = {
      error: failureError(reporterField(reporterField(rootFailure, "data"), "error")),
      ...(events.some(
        (event) =>
          reporterField(event, "type") === "test:diagnostic" &&
          optionalReporterField(reporterField(event, "data"), "kind") ===
            "post-test-async-activity",
      )
        ? { diagnosticKind: "post-test-async-activity" }
        : {}),
    };
  }
  evidence.measurements = events
    .filter(
      (event) =>
        reporterField(event, "type") === "test:diagnostic" &&
        optionalReporterField(reporterField(event, "data"), "kind") === "measurement",
    )
    .map((event) => reporterField(reporterField(event, "data"), "measurement"));
  const upstream =
    relativePath === upstreamOutageCase.entry &&
    ["openshell", "openshell-installers"].includes(laneName);
  if (upstream) {
    evidence.unfinishedStage = upstreamUnfinishedStage(events, evidence.measurements);
  }

  const terminalEvents = events.filter((event) => isTerminalEvent(event, absolutePath));
  const caseEvents = terminalEvents.filter(({ data }) => data.testType !== "suite");
  if (upstream && expectedTests.length === 1 && expectedTests[0] === upstreamOutageCase.name) {
    const interruptions = events.filter(
      (event) => reporterField(event, "type") === "test:interrupted",
    );
    const [interrupted] = interruptions;
    const [testCase] = caseEvents;
    if (
      output.error?.code === "ETIMEDOUT" &&
      evidence.unfinishedStage === "replacement" &&
      caseEvents.length === 0 &&
      interruptions.length === 1 &&
      optionalReporterField(
        optionalReporterField(interrupted, "data"),
        "singleUpstreamOutageCase",
      ) === true
    ) {
      evidence.openShellReplacement = upstreamReplacement(
        events,
        evidence.measurements,
        interrupted,
        "unfinished",
      );
    } else if (
      !output.error &&
      !output.signal &&
      !rootFailure &&
      interruptions.length === 0 &&
      terminalEvents.length === 1 &&
      testCase?.type === "test:fail" &&
      events.some((event) => reporterField(event, "type") === "test:upstream-outage-attribution") &&
      testCase.data.file === join(root, upstreamOutageCase.declaration) &&
      testCase.data.name === upstreamOutageCase.name &&
      testCase.data.nesting === 0 &&
      testCase.data.testType === "test"
    ) {
      const caseTimedOut =
        optionalReporterField(testCase.data.error, "failureType") === "testTimeoutFailure";
      if (!caseTimedOut || (output.status === 1 && evidence.unfinishedStage === "replacement")) {
        evidence.openShellReplacement = upstreamReplacement(
          events,
          evidence.measurements,
          testCase,
          caseTimedOut ? "unfinished" : "failed",
        );
      }
    }
  }
  let coverageAssertions: ReturnType<typeof assertionFailures>;
  if (
    recordsCoverage(process.env.GITHUB_WORKFLOW) &&
    !output.error &&
    !output.signal &&
    !rootFailure &&
    !events.some((event) => reporterField(event, "type") === "test:interrupted")
  ) {
    coverageAssertions = assertionFailures(events, terminalEvents, output.status);
    evidence.testRunExercised = coverageAssertions !== undefined;
  }
  evidence.tests = caseEvents.map((event) => {
    const { name, file, line, column, skip, todo, error, durationMs } = event.data;
    let caseFile = relativePath;
    if (typeof file === "string" && file.length > 0) {
      caseFile = repoRelativePath(root, file);
    } else if (file) {
      // The existing path operation reports this code for a non-string input.
      throw Object.assign(new TypeError("Reporter file path is not a string"), {
        code: "ERR_INVALID_ARG_TYPE",
      });
    }
    const status = testStatus(event);
    const namedAfterFile = name === absolutePath;
    const detail = failureError(error);
    if (namedAfterFile && isRecord(detail) && isRecord(detail.location)) {
      detail.location = { ...detail.location, file: caseFile };
    }
    return {
      name: namedAfterFile ? relativePath : name,
      ...(namedAfterFile && (status === "skipped" || status === "todo")
        ? { nameWasAbsolutePath: true }
        : {}),
      status,
      ...(coverageAssertions?.has(event) ? { assertionFailure: true } : {}),
      file: caseFile,
      line,
      column,
      skip,
      todo,
      error: detail,
      durationMs,
    };
  });
  const nativeProofEntry =
    laneName === "openshell-installers" &&
    nativeFirstAgentWrappers.has(relativePath) &&
    expectedTests.filter((name) => name === nativeRedeploymentCase).length === 1;
  const credentialReplacementEntry =
    laneName === "openshell-policy" &&
    relativePath === credentialReplacementCase.entry &&
    expectedTests.length === 1 &&
    expectedTests[0] === credentialReplacementCase.name;
  if (
    (nativeProofEntry || credentialReplacementEntry) &&
    output.status === 1 &&
    !output.error &&
    !output.signal &&
    !rootFailure &&
    !events.some((event) => reporterField(event, "type") === "test:interrupted")
  ) {
    // The native case is nested alongside other proofs. Policy must have no
    // siblings at all. In both cases require the actual declaration's terminal.
    const [terminal, duplicate] = nativeProofEntry
      ? terminalEvents.filter(({ data }) => data.name === nativeRedeploymentCase)
      : terminalEvents;
    const declaration = nativeProofEntry
      ? "tests/integration/local-first-agent-real.test.mjs"
      : credentialReplacementCase.declaration;
    if (
      !duplicate &&
      terminal?.type === "test:fail" &&
      terminal.data.testType === "test" &&
      terminal.data.file === join(root, declaration) &&
      terminal.data.nesting === (nativeProofEntry ? 1 : 0)
    ) {
      if (nativeProofEntry) {
        evidence[splitCaseFailure] = nativeProofFailure(
          evidence.tests,
          relativePath === nativeFirstAgentComposeEntry,
        );
      } else if (terminal.data.name === credentialReplacementCase.name) {
        const diagnostic = optionalReporterField(evidence.tests[0]?.error, "diagnostic");
        if (isRecord(diagnostic) && diagnostic.kind === "openshell-credential-replacement") {
          evidence[splitCaseFailure] = credentialReplacementDiagnostic(diagnostic.stage);
        }
      }
    }
  }
  // A skipped describe() never registers its tests, so only its suite event shows the skip.
  evidence.skippedSuites = terminalEvents
    .filter(
      ({ type, data }) =>
        type === "test:pass" && data.testType === "suite" && data.skip !== undefined,
    )
    .map(({ data }) => ({
      name: data.name === absolutePath ? relativePath : data.name,
      source: suiteSource(root, data),
    }));
}

// Read the redacted error on the named case. A sibling may report a different
// native proof failure, so scanning the file for any usable diagnostic is unsafe.
function nativeProofFailure(
  tests: readonly { name: unknown; error?: unknown }[],
  compose: boolean,
) {
  const test = tests.find(({ name }) => name === nativeRedeploymentCase);
  const diagnostic = optionalReporterField(test?.error, "diagnostic");
  return isRecord(diagnostic) && diagnostic.kind === "native-first-agent-proof"
    ? nativeFirstAgentProofDiagnostic(
        diagnostic.failureStage,
        undefined,
        compose ? diagnostic.modelPhase : undefined,
      )
    : undefined;
}

export function validateExpectedTests(
  path: string,
  expectedTests: readonly string[],
  tests: readonly unknown[],
  issues: Issue[],
): void {
  if (expectedTests.length === 0) {
    return;
  }
  const statusByName = new Map<string, TestStatus | "invalid">();
  for (const testCase of tests) {
    if (!isRecord(testCase) || typeof testCase.name !== "string") {
      issues.push(
        issue("invalid-test-evidence", "test evidence contains an invalid case entry", {
          file: path,
        }),
      );
      return;
    }
    // The relative path only labels this skip or TODO in the receipt. A sibling
    // can have that literal name and must satisfy its own manifest entry.
    if (
      testCase.nameWasAbsolutePath === true &&
      testCase.name === path &&
      ((testCase.status === "skipped" && testCase.skip !== undefined) ||
        (testCase.status === "todo" && testCase.todo !== undefined))
    ) {
      continue;
    }
    const previousStatus = statusByName.get(testCase.name);
    // A pass cannot erase a non-passing occurrence of the same required name.
    if (previousStatus === undefined || previousStatus === "passed") {
      const { status } = testCase;
      statusByName.set(
        testCase.name,
        status === "passed" || status === "failed" || status === "skipped" || status === "todo"
          ? status
          : "invalid",
      );
    }
  }
  for (const name of expectedTests) {
    const status = statusByName.get(name);
    if (status === undefined) {
      issues.push(
        issue("missing-expected-test", `expected test did not run: ${name}`, {
          file: path,
          name,
        }),
      );
    } else if (status !== "passed") {
      issues.push(
        issue("expected-test-not-passed", `expected test did not pass: ${name}`, {
          file: path,
          name,
          status,
        }),
      );
    }
  }
}
