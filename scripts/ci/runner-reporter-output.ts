import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { DEPLOYMENT_FAILURE_STEPS } from "../../packages/occ/src/deployment-failure-steps.ts";
import { failureSecrets, redactFailure, visibleFailureCategory } from "./failure-redaction.ts";
import { exercisedAssertionFailures, recordsCoverage } from "./full-integration-coverage.ts";
import { openShellReplacementCheckpoints, upstreamOutageCase } from "./openshell-progress.ts";
import {
  failureReports,
  type FailureReports,
  optionalReporterField,
  reporterField,
} from "./runner-failure-diagnostics.ts";
import { absoluteInputPath, issue, repoRelativePath } from "./runner-inputs.ts";
import { isRecord } from "./records.ts";
import { projectCauseLocation } from "./reporter-diagnostics.ts";
import { nativeFirstAgentProofDiagnostic } from "./reporter.ts";

// A superseded revision can change the CLI's selection while it waits. Report
// only its final category. Neither progress nor the previous serving ID proves
// which revision failed.
function reportedDeploymentCode(message: string) {
  const wait = "\nWaiting for the selected revision and Kubernetes gateway...\n";
  const duplicated = (marker: string) => message.indexOf(marker) !== message.lastIndexOf(marker);
  if (
    !message.includes(wait) ||
    duplicated(wait) ||
    duplicated("first-agent:") ||
    duplicated("The Agent deployment failed") ||
    message.includes("Locating the Kubernetes gateway and waiting for a real response")
  ) {
    return undefined;
  }
  const code = /\nfirst-agent: The Agent deployment failed \(([A-Z0-9_]+)\)\. \S[^\r\n]*\n$/.exec(
    message,
  )?.[1];
  return code && Object.hasOwn(DEPLOYMENT_FAILURE_STEPS, code) ? code : undefined;
}

// Only the split failure notice consumes this value; symbols stay out of result JSON.
export const splitCaseFailure = Symbol("failed declared split case");
// A throwing directive still needs its failure log even when Node counts a skip.
export const logCaseFailure = Symbol("report case failure");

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

type DirectiveStatus = "skipped" | "todo";
type TestStatus = "passed" | "failed" | DirectiveStatus;
type TestCase = {
  name: unknown;
  status: TestStatus;
  [logCaseFailure]: boolean;
  nameWasAbsolutePath?: true;
  assertionFailure?: true;
  file: string | undefined;
  line: unknown;
  column: unknown;
  skip: unknown;
  todo: unknown;
  error: unknown;
  durationMs: unknown;
};

type ReporterSource = {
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
  details?: FailureReports["details"] | undefined;
  skippedPass?: boolean;
  directiveDetails?: FailureReports["directiveDetails"];
  fileFailure?: { error: unknown; diagnosticKind?: "post-test-async-activity" };
  measurements: unknown[];
  unfinishedStage?: "installation" | "replacement" | undefined;
  openShellReplacement?: OpenShellReplacement | undefined;
  [splitCaseFailure]?: ReturnType<typeof nativeFirstAgentProofDiagnostic>;
  testRunExercised: boolean;
  tests: TestCase[];
  skippedSuites: { name: unknown; source: ReporterSource | undefined }[];
};

function isCoordinate(value: unknown, minimum = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function reporterSource(
  root: string,
  data: Record<string, unknown>,
  onlyFile?: string,
): ReporterSource | undefined {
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
    if (onlyFile !== undefined && file !== onlyFile) {
      return undefined;
    }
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
    const source: ReporterSource = { file };
    for (const key of ["line", "column", "nesting"] as const) {
      const coordinate = data[key];
      if (isCoordinate(coordinate, key === "nesting" ? 0 : 1)) {
        source[key] = coordinate;
      }
    }
    return source;
  } catch {
    return undefined;
  }
}

function throwLocation(data: Record<string, unknown>, source: ReporterSource | undefined) {
  const location = projectCauseLocation(data.throwLocation);
  return source && location ? { file: source.file, ...location } : undefined;
}

// Keep the throw location distinct from the declaration. Only the failure
// previously shown for the file can contribute free-form text to a public row.
function fileNamedError(
  data: Record<string, unknown>,
  source: ReporterSource | undefined,
  fileError: unknown,
) {
  if (!source || !isRecord(data.error)) {
    return undefined;
  }
  const location = throwLocation(data, source);
  if (isRecord(fileError)) {
    return { ...fileError, location };
  }
  return location ? { location } : undefined;
}

// A second failure with the file's name can be a wrapper or another test.
// Keep only fixed Node fields.
function additionalFileError(error: unknown) {
  if (!isRecord(error)) {
    return undefined;
  }
  const { code, name, failureType, exitCode, signal, message } = error;
  return {
    code: code === "ERR_TEST_FAILURE" ? code : undefined,
    name: name === "Error" ? name : undefined,
    failureType: failureType === "testCodeFailure" ? failureType : undefined,
    exitCode: Number.isInteger(exitCode) ? exitCode : undefined,
    signal:
      signal === "SIGABRT" || signal === "SIGKILL" || signal === "SIGTERM" ? signal : undefined,
    message: message === "test failed" ? message : undefined,
  };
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

// Node counts a present skip before a TODO, even with a falsy reason or a throw.
function directiveStatus(data: Record<string, unknown>): DirectiveStatus | undefined {
  if (data.skip !== undefined) {
    return "skipped";
  }
  return data.todo !== undefined ? "todo" : undefined;
}

function isTopLevelDirective(data: Record<string, unknown>) {
  return data.nesting === 0 && data.testType !== "suite" && directiveStatus(data) !== undefined;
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
  if (data.testType === "suite") {
    return true;
  }
  // A directive distinguishes a real case from Node's file wrapper even
  // when a callback registered the case without source coordinates.
  return data.name === absolutePath
    ? directiveStatus(data) !== undefined
    : Number.isInteger(data.line);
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
  const failureError = (error: unknown, event?: TerminalEvent) => {
    if (
      !isRecord(error) ||
      !isRecord(error.diagnostic) ||
      error.diagnostic.kind !== "owner-first-agent"
    ) {
      return redactFailure(error, secrets, root);
    }
    const { diagnostic, ...failure } = error;
    const { invocation, complete } = diagnostic;
    if (
      relativePath !== "tests/integration/dev-up-openshell-k3d-real.test.mjs" ||
      event?.type !== "test:fail" ||
      event.data.testType !== "test" ||
      event.data.nesting !== 0 ||
      event.data.file !== absolutePath ||
      event.data.name !== "dev-up installs the pinned OpenShell profile in its owned k3d cluster" ||
      (invocation !== "initial" && invocation !== "repeat")
    ) {
      return redactFailure(failure, secrets, root);
    }
    const code =
      complete === true
        ? visibleFailureCategory(failure.message, secrets, root, reportedDeploymentCode)
        : undefined;
    // Keep the existing advice, but never bring more child output into the
    // job log. Apply the ordinary limit again after adding the fixed summary.
    const prior = redactFailure(failure, secrets, root).message;
    const reason = code ? `The CLI reported ${code}.` : "Deployment code unavailable.";
    const summary = `First-Agent setup failed on the ${invocation} call. ${reason}`;
    const message = prior ? `${summary}\n${prior}` : summary;
    return redactFailure({ ...failure, message }, secrets, root);
  };
  const reports = failureReports(events, absolutePath, secrets, root, (data) => {
    // A nonzero exit always keeps full details, so ordinary cases need no new site.
    if (output.status && data.name !== absolutePath) {
      return undefined;
    }
    return throwLocation(data, reporterSource(root, data, relativePath));
  });
  evidence.details = reports?.details;
  const rootFailures = events.filter((event): event is TerminalEvent => {
    if (reporterField(event, "type") !== "test:fail") {
      return false;
    }
    const data = reporterField(event, "data");
    return isRecord(data) && data.file === absolutePath && data.name === absolutePath;
  });

  // Only the first match used to supply public detail. Move it to its case
  // when possible, without losing a separate wrapper failure.
  const [rootFailure] = rootFailures;
  const firstError = rootFailure && failureError(rootFailure.data.error);
  const fileFailure =
    rootFailure && isTopLevelDirective(rootFailure.data)
      ? rootFailures.find(({ data }) => directiveStatus(data) === undefined)
      : rootFailure;
  const diagnostics = events
    .filter((event) => reporterField(event, "type") === "test:diagnostic")
    .map((event) => reporterField(event, "data"));
  const postTestActivity =
    rootFailure &&
    diagnostics.some((data) => optionalReporterField(data, "kind") === "post-test-async-activity");
  // Keep the category even if Node supplied no separate wrapper error.
  if (fileFailure || postTestActivity) {
    const data = fileFailure?.data;
    const error =
      fileFailure === rootFailure ? firstError : additionalFileError(failureError(data?.error));
    evidence.fileFailure = {
      error:
        data && directiveStatus(data)
          ? fileNamedError(data, reporterSource(root, data, relativePath), error)
          : error,
      ...(postTestActivity ? { diagnosticKind: "post-test-async-activity" } : {}),
    };
  }
  evidence.measurements = diagnostics
    .filter((data) => optionalReporterField(data, "kind") === "measurement")
    .map((data) => reporterField(data, "measurement"));
  const upstream =
    relativePath === upstreamOutageCase.entry &&
    ["openshell", "openshell-installers"].includes(laneName);
  if (upstream) {
    evidence.unfinishedStage = upstreamUnfinishedStage(events, evidence.measurements);
  }

  const terminalEvents = events.filter((event) => isTerminalEvent(event, absolutePath));
  const caseEvents = terminalEvents.filter(({ data }) => data.testType !== "suite");
  // A passing, literally named skip (or TODO case) already requires full
  // diagnostics. File labels and throws need a separate reason to save text.
  evidence.skippedPass = terminalEvents.some(
    ({ type, data }) =>
      type === "test:pass" &&
      data.name !== absolutePath &&
      (data.skip !== undefined || (data.testType !== "suite" && data.todo !== undefined)),
  );
  if (reports && !evidence.skippedPass && !output.status) {
    evidence.directiveDetails = reports.directiveDetails;
  }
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
  evidence.tests = caseEvents.map((event): TestCase => {
    const { name, file, line, column, skip, todo, error, durationMs } = event.data;
    const status: TestStatus =
      directiveStatus(event.data) ?? (event.type === "test:fail" ? "failed" : "passed");
    if (name === absolutePath) {
      // The display label is public. Only attribute source to the verified entry,
      // and never copy directive reasons or nested failure text into these rows.
      const source = reporterSource(root, event.data, relativePath);
      const prior = event === rootFailure ? firstError : undefined;
      const detail = isTopLevelDirective(event.data)
        ? fileNamedError(event.data, source, prior)
        : undefined;
      return {
        name: relativePath,
        nameWasAbsolutePath: true,
        [logCaseFailure]: event.type === "test:fail" && detail !== undefined,
        status,
        file: source?.file,
        line: source?.line,
        column: source?.column,
        skip: skip === undefined ? undefined : true,
        todo: todo === undefined ? undefined : true,
        error: detail,
        durationMs,
      };
    }
    let caseFile = relativePath;
    if (typeof file === "string" && file.length > 0) {
      caseFile = repoRelativePath(root, file);
    } else if (file) {
      // The existing path operation reports this code for a non-string input.
      throw Object.assign(new TypeError("Reporter file path is not a string"), {
        code: "ERR_INVALID_ARG_TYPE",
      });
    }
    return {
      name,
      status,
      [logCaseFailure]: event.type === "test:fail",
      ...(coverageAssertions?.has(event) ? { assertionFailure: true } : {}),
      file: caseFile,
      line,
      column,
      skip,
      todo,
      error: failureError(error, event),
      durationMs,
    };
  });
  const nativeProofEntry =
    laneName === "openshell-installers" &&
    nativeFirstAgentWrappers.has(relativePath) &&
    expectedTests.filter((name) => name === nativeRedeploymentCase).length === 1;
  if (
    nativeProofEntry &&
    output.status === 1 &&
    !output.error &&
    !output.signal &&
    !rootFailure &&
    !events.some((event) => reporterField(event, "type") === "test:interrupted")
  ) {
    const [terminal, duplicate] = terminalEvents.filter(
      ({ data }) => data.name === nativeRedeploymentCase,
    );
    if (
      !duplicate &&
      terminal?.type === "test:fail" &&
      terminal.data.testType === "test" &&
      terminal.data.file === join(root, "tests/integration/local-first-agent-real.test.mjs") &&
      terminal.data.nesting === 1
    ) {
      evidence[splitCaseFailure] = nativeProofFailure(
        evidence.tests,
        relativePath === nativeFirstAgentComposeEntry,
      );
    }
  }
  // A skipped describe() never registers its tests, so only its suite event shows the skip.
  evidence.skippedSuites = terminalEvents
    .filter(
      ({ type, data }) =>
        data.testType === "suite" &&
        directiveStatus(data) === "skipped" &&
        (type === "test:pass" || data.name === absolutePath),
    )
    .map(({ data }) => ({
      name: data.name === absolutePath ? relativePath : data.name,
      source: reporterSource(root, data, data.name === absolutePath ? relativePath : undefined),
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
    if (testCase.nameWasAbsolutePath === true && testCase.name === path) {
      const directive = directiveStatus(testCase);
      if (directive !== undefined && directive === testCase.status) {
        continue;
      }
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
