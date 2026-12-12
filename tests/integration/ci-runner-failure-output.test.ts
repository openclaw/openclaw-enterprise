import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import {
  failureSecrets,
  redactFailureDetail,
  redactOutputLine,
} from "../../scripts/ci/failure-redaction.ts";
import { nestedLocations } from "../../scripts/ci/reporter-diagnostics.ts";
import reporter from "../../scripts/ci/reporter.ts";
import { failureDetails } from "../../scripts/ci/runner-failure-diagnostics.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import {
  createRunnerFixture,
  laneArgs,
  runnerArtifactPaths,
  runRunnerSync,
  writeRunnerManifest,
} from "../helpers/ci-runner-fixture.ts";

import { createRequire } from "node:module";
import {
  observeWorkspaceNodeRead,
  recordWorkspaceNodeObservation,
} from "../../apps/controller/src/gateway/workspace-node-observation.ts";
import { ActivationPendingError } from "../../packages/occ/src/errors.ts";
import { createReplacementNodeObservation } from "../helpers/openshell-workspace-node-observation.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((line: unknown) => typeof line === "string");
}

type ReporterEvent =
  | { type: "test:pass" | "test:start" | "test:progress" }
  | { type: "test:fail"; stack: string | undefined }
  | { type: "test:output"; data: { lines: string[]; omitted: number } };

function reporterEvent(value: unknown): ReporterEvent {
  assert(isRecord(value) && isRecord(value.data), "reporter event must carry data");
  const { type, data } = value;
  switch (type) {
    case "test:pass":
    case "test:start":
    case "test:progress":
      return { type };
    case "test:fail": {
      const stack = isRecord(data.error) ? data.error.stack : undefined;
      assert(stack === undefined || typeof stack === "string", "invalid reporter failure stack");
      return { type, stack };
    }
    case "test:output": {
      const { lines, omitted } = data;
      assert(isStringArray(lines) && typeof omitted === "number", "invalid reporter output tail");
      assert(
        Object.keys(value).length === 2 && Object.keys(data).length === 2,
        "unexpected output fields",
      );
      return { type, data: { lines, omitted } };
    }
    default:
      assert.fail("unexpected reporter event");
  }
}

function outputTail(events: ReporterEvent[]) {
  const tail = events.at(-1);
  assert(tail?.type === "test:output", "the output tail must be the final event");
  return tail.data;
}

function compactFileResult(value: unknown) {
  assert(isRecord(value) && Array.isArray(value.files), "missing result files");
  const [file]: unknown[] = value.files;
  assert(
    isRecord(file) && typeof file.status === "string" && Array.isArray(file.tests),
    "invalid file result",
  );
  const tests = file.tests.map((entry: unknown) => {
    assert(
      isRecord(entry) && typeof entry.name === "string" && typeof entry.status === "string",
      "invalid compact test result",
    );
    const { name, status, error } = entry;
    if (name === "long failure") {
      assert(
        isRecord(error) && typeof error.message === "string",
        "missing compact failure message",
      );
      assert(error.stack === undefined, "the compact failure must omit its stack");
      return { name, status, message: error.message };
    }
    return { name, status };
  });
  return { status: file.status, measurements: file.measurements, tests };
}

function failureDiagnostics(value: unknown) {
  assert(
    isRecord(value) && typeof value.lane === "string" && Array.isArray(value.failures),
    "invalid diagnostics report",
  );
  assert.equal(value.failures.length, 1);
  const [record]: unknown[] = value.failures;
  assert(
    isRecord(record) && Array.isArray(record.tests) && isRecord(record.output),
    "invalid file diagnostics",
  );
  const tests: unknown[] = record.tests;
  const detail = tests.find((entry) => isRecord(entry) && entry.name === "long failure");
  assert(
    isRecord(detail) && typeof detail.message === "string" && typeof detail.stack === "string",
    "missing full failure details",
  );
  const { lines, omittedLines } = record.output;
  assert(isStringArray(lines), "missing diagnostic output lines");
  return {
    lane: value.lane,
    file: record.file,
    omittedTests: record.omittedTests,
    detail: { line: detail.line, message: detail.message, stack: detail.stack },
    output: { lines, omittedLines },
  };
}

test("only bounded Gateway observations survive passing and failing reports", async () => {
  const kind = "gateway-after-refusal";
  const allowed = [
    { kind, target: "same-pod", read: "matched" },
    { kind, target: "different-pod", read: "different" },
    { kind, target: "none", read: "http-503" },
    { kind, target: "unconfirmed", read: "http-404" },
    { kind, target: "none", read: "unconfirmed" },
  ];
  const privateValue = "private-workspace-detail";
  const messages = [
    ...allowed.map((value) => JSON.stringify(value)),
    JSON.stringify({ ...allowed[0], extra: privateValue }),
    JSON.stringify({ ...allowed[0], target: privateValue }),
    JSON.stringify({ ...allowed[0], read: privateValue }),
    JSON.stringify({ kind, read: "matched" }),
    `{"kind":"gateway-after-refusal","read":"${privateValue}"`,
  ];
  const diagnostics = messages.map((message) => ({
    type: "test:diagnostic",
    data: { file: "channel.test.ts", message: `openclaw-ci-measurement ${message}` },
  }));
  for (const type of ["test:pass", "test:fail"]) {
    const measurements: unknown[] = [];
    const types: string[] = [];
    for await (const chunk of reporter([...diagnostics, { type, data: { name: "channel" } }])) {
      assert.equal(chunk.includes(privateValue), false);
      const event: unknown = JSON.parse(chunk);
      assert.ok(isRecord(event) && typeof event.type === "string" && isRecord(event.data));
      types.push(event.type);
      if (event.data.kind === "measurement") {
        measurements.push(event.data.measurement);
      }
    }
    assert.deepEqual(measurements, allowed);
    assert.ok(types.includes(type));
    assert.equal(types.includes("test:output"), type === "test:fail");
  }
});

test("the reporter forwards a failed file's output tail and whole stack only", async () => {
  const render = async (events: Iterable<{ type: string; data: object }>) => {
    const lines: ReporterEvent[] = [];
    let text = "";
    for await (const chunk of reporter(events)) {
      text += chunk;
    }
    for (const line of text.split("\n").filter(Boolean)) {
      const value: unknown = JSON.parse(line);
      lines.push(reporterEvent(value));
    }
    return lines;
  };
  const chatter = [
    { type: "test:stdout", data: { file: "a.mjs", message: "first line\nsplit " } },
    { type: "test:stderr", data: { file: "a.mjs", message: "err\n" } },
    { type: "test:stdout", data: { file: "a.mjs", message: "line\n" } },
    { type: "test:diagnostic", data: { file: "/repo/a.mjs", message: "phase timings" } },
    { type: "test:diagnostic", data: { message: "tests 1" } },
    ...Array.from({ length: 1_000 }, (_, index) => ({
      type: "test:stdout",
      data: { file: "a.mjs", message: `bulk ${index}\n` },
    })),
    { type: "test:stdout", data: { file: "a.mjs", message: "no newline" } },
  ];
  // A passing file sends only its case events.
  const passing = await render([...chatter, { type: "test:pass", data: { name: "case" } }]);
  assert.deepEqual(
    passing.map(({ type }) => type),
    ["test:pass"],
  );
  const failing = await render([
    { type: "test:stdout", data: { file: "a.mjs", message: "first line\nsplit " } },
    { type: "test:stderr", data: { file: "a.mjs", message: "err\n" } },
    { type: "test:stdout", data: { file: "a.mjs", message: "line\n" } },
    { type: "test:diagnostic", data: { file: "/repo/a.mjs", message: "phase timings" } },
    { type: "test:diagnostic", data: { message: "tests 1" } },
    { type: "test:fail", data: { name: "case", details: { error: new Error("boom") } } },
    { type: "test:stdout", data: { file: "a.mjs", message: "no newline" } },
  ]);
  assert.deepEqual(failing.at(-1), {
    type: "test:output",
    data: {
      lines: [
        "stdout: first line",
        "stderr: err",
        "stdout: split line",
        "diagnostic: phase timings",
        "stdout: no newline",
      ],
      omitted: 0,
    },
  });
  const failure = failing.at(0);
  assert(
    failure?.type === "test:fail" &&
      typeof failure.stack === "string" &&
      /^at /.test(failure.stack),
    "the first event must carry the failure stack",
  );
  // The tail keeps the last 400 lines and counts the rest.
  const chatty = await render([...chatter, { type: "test:fail", data: { name: "case" } }]);
  const tail = outputTail(chatty);
  assert.equal(tail.lines.length, 400);
  assert.equal(tail.lines.at(-1), "stdout: no newline");
  assert.equal(tail.lines.at(0), "stdout: bulk 601");
  assert.equal(tail.omitted, 605);

  // A split marker can arrive after stderr has already pushed its separator out
  // of the tail. Only an ordinary blank contributes to the omitted-line count.
  for (const marker of [true, false]) {
    const events = [
      { type: "test:stdout", data: { message: marker ? "\nopenclaw-ci-" : "\n" } },
      {
        type: "test:stderr",
        data: { message: Array.from({ length: 801 }, (_, i) => `err ${i}\n`).join("") },
      },
      {
        type: "test:stdout",
        data: {
          message: marker
            ? 'progress {"kind":"openshell-stage","stage":"installation","outcome":"started"}\n'
            : "resumed\n",
        },
      },
      { type: "test:fail", data: { name: "case" } },
    ];
    const result = outputTail(await render(events));
    assert.deepEqual(result.lines, [
      ...Array.from(
        { length: marker ? 400 : 399 },
        (_, i) => `stderr: err ${i + (marker ? 401 : 402)}`,
      ),
      ...(marker ? [] : ["stdout: resumed"]),
    ]);
    assert.equal(result.omitted, marker ? 401 : 403);
  }

  const secrets = failureSecrets([{ JOB_ONLY_KEY: "jobonlyopaque123" }]);
  const decisive = `${"x".repeat(700)}\nAuthorization: Basic c2hvcnQ=\nprobe code MODEL_PROBE_CPU_STARVED key jobonlyopaque123`;
  const detail = redactFailureDetail(
    { message: decisive, stack: "at helper (/repo/tests/a.mjs:2:3)\nat next (/repo/b.mjs:4:5)" },
    secrets,
    "/repo",
  );
  assert(typeof detail?.message === "string", "missing redacted failure message");
  // The whole message survives where the job log keeps 600 characters.
  assert(
    /probe code MODEL_PROBE_CPU_STARVED key \[env:JOB_ONLY_KEY\]$/.test(detail.message),
    "whole message must retain the redacted probe result",
  );
  assert(
    /\n\[redacted credential-bearing line\]\n/.test(detail.message),
    "authorization line must be redacted",
  );
  assert.equal(detail.stack, "at helper (tests/a.mjs:2:3)\nat next (b.mjs:4:5)");
  assert.equal(redactFailureDetail(undefined, secrets, "/repo"), undefined);
  assert(
    redactOutputLine(
      `stdout: proxy ${syntheticCredentialUrl({ username: "user", password: "pw", host: "example.test", port: undefined })}`,
      secrets,
      "/repo",
      1_000,
    ) === "[redacted credential-bearing line]",
    "unexpected redaction result",
  );
  assert.equal(
    redactOutputLine(`stdout: ${"y".repeat(2_000)}`, secrets, "/repo", 1_000),
    `stdout: ${"y".repeat(992)}... [truncated]`,
  );
  // A token the shape cannot match whole still drops its line.
  assert(
    redactOutputLine("stdout: Bearer abcdefghij%rest-of-the-value", secrets, "/repo", 1_000) ===
      "[redacted credential-bearing line]",
    "unexpected redaction result",
  );
  assert(
    redactFailureDetail({ message: "header Token abcdefgh%ijklmnop" }, secrets, "/repo")
      ?.message === "[redacted credential-bearing line]",
    "unexpected redaction result",
  );
  assert.equal(
    redactFailureDetail({ message: "SyntaxError: Unexpected token '}'" }, secrets, "/repo")
      ?.message,
    "SyntaxError: Unexpected token '}'",
  );
  // A message the reporter cut at 16 KiB still loses its possibly split tail after
  // the raw pass has shortened it. A run without spaces that reaches the cut can be a
  // split token, so it goes whole.
  const cutMessage = `Bearer abcdefgh leak-value\n${"x".repeat(16_384 - 27 - 11)}jobonlyopaq`;
  assert.equal(cutMessage.length, 16_384);
  assert.equal(
    redactFailureDetail({ message: cutMessage }, secrets, "/repo")?.message,
    "[redacted credential-bearing line]\n",
  );
  // With spaces in it, the same message keeps its safe prefix: all but the last 256
  // characters of the redacted text.
  const cutWords = `Bearer abcdefgh leak-value\n${"x ".repeat(8_173)}jobonlyopaq`;
  assert.equal(cutWords.length, 16_384);
  assert.equal(
    redactFailureDetail({ message: cutWords }, secrets, "/repo")?.message,
    `[redacted credential-bearing line]\n${"x ".repeat(8_173).slice(0, -253)}`,
  );
  // A control character inside a private key header cannot keep its body.
  const keyDetail = redactFailureDetail(
    {
      message: "-----BEGIN RSA PRIV\u0000ATE KEY-----\nMIIEbodyline\n-----END RSA PRIVATE KEY-----",
    },
    secrets,
    "/repo",
  )?.message;
  assert(
    typeof keyDetail === "string" && !/MIIEbodyline/.test(keyDetail),
    "redacted detail must omit the private key body",
  );
  // A credential marker drops its whole line, though the token shape consumes the marker.
  const sameLine = redactFailureDetail(
    {
      message: "before\nBearer abcdefgh unrelated-runtime-value-12345\nafter",
      stack: "at test (Bearer abcdefgh unrelated-runtime-value-12345)\nat next (b.mjs:1:1)",
    },
    secrets,
    "/repo",
  );
  assert(
    sameLine?.message === "before\n[redacted credential-bearing line]\nafter",
    "message must redact the full credential line",
  );
  assert(
    sameLine?.stack === "[redacted credential-bearing line]\nat next (b.mjs:1:1)",
    "stack must redact the full credential frame",
  );
  assert(
    redactFailureDetail({ message: "Bear\u001b[0mer abcdefgh other-value-9" }, secrets, "/repo")
      ?.message === "[redacted credential-bearing line]",
    "message must redact the credential line with control characters",
  );
  assert(
    redactOutputLine("stdout: Bear\u001b[0mer abcdefgh other-value-9", secrets, "/repo", 1_000) ===
      "[redacted credential-bearing line]",
    "unexpected redaction result",
  );
  // A private key is replaced whole, its body lines included.
  assert(
    redactFailureDetail(
      {
        message:
          "key\n-----BEGIN RSA PRIVATE KEY-----\nMIIEbody\n-----END RSA PRIVATE KEY-----\nend",
      },
      secrets,
      "/repo",
    )?.message === "key\n[redacted]\nend",
    "unexpected redaction result",
  );
  // Each line of a multi-line env value (a PEM body) is redacted on its own.
  const pem = failureSecrets([{ TLS_KEY: "line one opaque value\nline two opaque value\n" }]);
  assert(
    redactOutputLine("stdout: line two opaque value", pem, "/repo", 1_000) ===
      "stdout: [env:TLS_KEY]",
    "unexpected redaction result",
  );
  // The rest of a line cut at the input limit is dropped, not started as a new line.
  const cut = await render([
    { type: "test:stdout", data: { file: "a.mjs", message: "z".repeat(16_400) } },
    { type: "test:stdout", data: { file: "a.mjs", message: "1234567890 tail\nnext line\n" } },
    { type: "test:fail", data: { name: "case" } },
  ]);
  const cutLines = outputTail(cut).lines;
  assert.equal(cutLines.length, 2);
  const [clippedLine, nextLine] = cutLines;
  assert.equal(clippedLine?.length, 16_384);
  assert.equal(nextLine, "stdout: next line");
});

test("run keeps a failed file's whole messages, stacks and output in the diagnostics report", async (t) => {
  const root = await createRunnerFixture(t);
  const { statePath, resultsPath } = runnerArtifactPaths(root, "details");
  const failedPhase = {
    kind: "openshell-sandbox-phase",
    stage: "network-policy",
    outcome: "failed",
    elapsedMs: 1_234,
  };
  const failedStage = { ...failedPhase, kind: "openshell-stage" };
  const failedCheck = {
    kind: "openshell-network-policy-check",
    check: "provider-denial-observed",
  };
  const teardown = { kind: "openshell-fixture-teardown", outcome: "failed" };
  const nativeBodyCheck = {
    kind: "openshell-native-policy-check",
    stage: "native-policy-scopes",
    primaryCheck: "read.unauthenticated-code-16",
    cleanupCheck: null,
  };
  const nativeCleanupCheck = {
    ...nativeBodyCheck,
    primaryCheck: null,
    cleanupCheck: "cleanup.restore-auth.helm-upgrade",
  };
  const nativeBothChecks = { ...nativeBodyCheck, cleanupCheck: nativeCleanupCheck.cleanupCheck };
  const gatewayStatus = {
    kind: "openshell-gateway-turn-failure",
    checkpoint: "http-status",
    turn: 1,
    status: 503,
  };
  const gatewayRequest = { ...gatewayStatus, checkpoint: "turn-request", turn: 2, status: null };
  const gatewayNative = { ...gatewayStatus, checkpoint: "native-evidence", turn: 0, status: null };
  const gatewayUnknownStatus = { ...gatewayStatus, status: null };
  const phaseDiagnostics = [
    failedPhase,
    failedStage,
    failedCheck,
    { ...failedCheck, check: "fixture-opaque-phase-detail\nunknown check" },
    { ...teardown, outcome: "fixture-opaque-phase-detail" },
    nativeBodyCheck,
    nativeCleanupCheck,
    nativeBothChecks,
    { ...nativeBodyCheck, primaryCheck: "fixture-opaque-phase-detail" },
    { ...nativeBodyCheck, cleanupCheck: "fixture-opaque-phase-detail" },
    { ...nativeBodyCheck, stage: "fixture-opaque-phase-detail" },
    { ...nativeBodyCheck, primaryCheck: null },
    gatewayStatus,
    gatewayRequest,
    gatewayNative,
    gatewayUnknownStatus,
    { ...gatewayStatus, checkpoint: "fixture-opaque-phase-detail" },
    { ...gatewayStatus, turn: 3 },
    { ...gatewayStatus, turn: "1" },
    { ...gatewayStatus, status: 999 },
    { ...gatewayRequest, status: 200 },
    { ...gatewayNative, turn: 1 },
  ].map(
    (measurement) =>
      `openclaw-ci-measurement ${JSON.stringify({ ...measurement, detail: "fixture-opaque-phase-detail" })}`,
  );
  await writeFile(
    join(root, "tests/integration/details.test.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import test from "node:test";',
      'test("passes", () => {});',
      'import { writeFileSync } from "node:fs";',
      "import { boundedTeardown } from " +
        JSON.stringify(new URL("../helpers/bounded-teardown.ts", import.meta.url).href) +
        ";",
      'test("long failure", (t) => {',
      "  const { context } = boundedTeardown(t, {",
      "    log() {},",
      '    onOutcome(outcome) { t.diagnostic("openclaw-ci-measurement " + JSON.stringify({ kind: "openshell-fixture-teardown", outcome })); },',
      "  });",
      '  context.after(() => writeFileSync("teardown-completed", "yes"));',
      '  context.after(() => { throw new Error("fixture cleanup failed"); });',
      '  console.log("progress before the failure");',
      "  console.error(`credential ${process.env.CI_RUNNER_FIXTURE_CREDENTIAL}`);",
      '  console.log("Authorization: Bearer abcdefghijklmnop0123");',
      '  t.diagnostic("phase timings 1234 ms");',
      `  for (const message of ${JSON.stringify(phaseDiagnostics)}) t.diagnostic(message);`,
      '  assert.fail(`password="fixture,\\nprivate-tail" phase=after\\nOCSF-JSON {"payload":"structured-private-early"}\\n${"stage line\\n".repeat(80)}OCSF-JSON {"payload":"structured-private-late"\\ndecisive line ${process.env.CI_RUNNER_FIXTURE_CREDENTIAL}`);',
      "});",
      'test("clipped failure", () => {',
      '  const clipped = (prefix, tail) => prefix.padEnd(16_384 - 9, "x") + "\\n" + tail;',
      '  const error = new Error(clipped("OCSF-JSON ", process.env.CI_RUNNER_FIXTURE_CREDENTIAL));',
      '  error.stack = "Error: clipped\\n    " + clipped("at OCSF-JSON ", "at " + process.env.CI_RUNNER_FIXTURE_CREDENTIAL).replace("\\n", "\\n    ");',
      "  throw error;",
      "});",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(root, "tests/integration/quiet.test.mjs"),
    'import test from "node:test";\ntest("quiet", () => { console.log("passing output"); });\n',
  );
  await writeRunnerManifest(root, {
    lanes: {
      details: {
        files: [
          { path: "tests/integration/details.test.mjs" },
          { path: "tests/integration/quiet.test.mjs" },
        ],
      },
    },
  });

  const result = runRunnerSync(laneArgs(root, "details", statePath, resultsPath));

  assert.equal(result.status, 1);
  const summary: unknown = JSON.parse(await readFile(resultsPath, "utf8"));
  const compact = compactFileResult(summary);
  assert.equal(compact.status, "failed");
  const measurements = [
    failedPhase,
    failedStage,
    failedCheck,
    nativeBodyCheck,
    nativeCleanupCheck,
    nativeBothChecks,
    gatewayStatus,
    gatewayRequest,
    gatewayNative,
    gatewayUnknownStatus,
    teardown,
  ];
  assert(isDeepStrictEqual(compact.measurements, measurements), "unexpected accepted measurements");
  assert.equal(await readFile(join(root, "teardown-completed"), "utf8"), "yes");
  const failed = compact.tests.find(({ name }) => name === "long failure");
  // Results and the job log keep the short message only.
  assert(typeof failed?.message === "string", "missing long failure in compact results");
  assert(/\.\.\. \[truncated\]$/.test(failed.message), "compact message must be truncated");
  assert(
    /password="\[redacted\]" phase=after/.test(failed.message),
    "compact message must redact the password",
  );
  assert(
    !/private-tail|decisive line/.test(failed.message),
    "compact message must omit private and full detail",
  );
  assert(
    /run-tests: whole failure messages, stacks and output tails are in .*state\/details\.json\.diagnostics\.json \(artifact diagnostics-<prefix>-details-attempt-(?:\d+|<N>)\)/.test(
      result.stderr,
    ),
    "job log must point to the diagnostics artifact",
  );
  const text = await readFile(`${statePath}.diagnostics.json`, "utf8");
  assert(
    !/secretauthvalue|abcdefghijklmnop0123|private-tail|passing output/.test(text),
    "diagnostics must omit secrets and passing output",
  );
  assert(
    !/fixture-opaque-phase-detail/.test(`${result.stdout}\n${result.stderr}\n${text}`),
    "job output and diagnostics must omit private measurement fields",
  );
  const surfaces = `${JSON.stringify(summary)}\n${result.stdout}\n${result.stderr}\n${text}`;
  assert(
    !/structured-private|OCSF-JSON/.test(surfaces),
    "structured private lines must be omitted",
  );
  // Removing a structured line must not hide the reporter's cut through a secret.
  assert.equal(compact.tests.find(({ name }) => name === "clipped failure")?.status, "failed");
  assert(!/secretau|at secre/.test(surfaces), "clipped secret fragments must be omitted");
  const report: unknown = JSON.parse(text);
  const record = failureDiagnostics(report);
  assert.equal(record.lane, "details");
  assert.equal(record.file, "tests/integration/details.test.mjs");
  assert.equal(record.omittedTests, 0);
  const { detail } = record;
  assert.equal(detail.line, 18);
  assert(
    /decisive line \[env:CI_RUNNER_FIXTURE_CREDENTIAL\]$/.test(detail.message),
    "diagnostics must retain the redacted decisive line",
  );
  assert(
    /tests\/integration\/details\.test\.mjs:18:\d+/.test(detail.stack),
    "diagnostics must retain the original failure frame",
  );
  // stdout and stderr arrive on separate pipes, so only the set of lines is fixed.
  assert(
    isDeepStrictEqual([...record.output.lines].sort(), [
      "[redacted credential-bearing line]",
      "diagnostic: phase timings 1234 ms",
      "stderr: credential [env:CI_RUNNER_FIXTURE_CREDENTIAL]",
      "stdout: progress before the failure",
    ]),
    "unexpected diagnostic output lines",
  );
  assert.equal(record.output.omittedLines, 0);
});

test("run withholds a saved diagnostic field when its input limit splits a registered value", async (t) => {
  const root = await createRunnerFixture(t);
  const { statePath, resultsPath } = runnerArtifactPaths(root, "registered-bound");
  const file = "tests/integration/registered-bound.test.ts";
  const limit = 16_384;
  const registered = "syntheticClippedPrivate_ending_not_a_secret";
  const start = "ENOENT before limit\nBearer x1\nBearer y2\nBearer z3\n";
  const lineGrowth = 3 * ("[redacted credential-bearing line]".length - "Bearer x1".length);
  const beforeValue = (charactersAtBound: number) =>
    start + "x".repeat(limit - start.length - lineGrowth - 1 - charactersAtBound) + "\n";
  const cut = beforeValue(23) + registered + "\nEPIPE after limit";
  const rawCut =
    start +
    "x".repeat(beforeValue(23).length - start.length - 521) +
    "\n" +
    "ENOENT earlier raw-cut detail " +
    "n".repeat(490) +
    "\n" +
    registered +
    "\n" +
    "z".repeat(350);
  assert.ok(cut.length < limit && rawCut.length > limit);
  const messages = {
    lf: cut,
    crlf: cut.replaceAll("\n", "\r\n"),
    rawCut,
    endsAtBound: beforeValue(registered.length) + registered + "\nEPIPE after limit",
    startsAtBound: beforeValue(0) + registered + "\nEPIPE after limit",
    unrelated: "ENOENT separate failure\nEPIPE separate context",
  };
  await writeFile(join(root, "tests/integration/registered-bound.json"), JSON.stringify(messages));
  await writeFile(
    join(root, file),
    [
      'import { readFileSync } from "node:fs";',
      'import test from "node:test";',
      'const messages = JSON.parse(readFileSync(new URL("./registered-bound.json", import.meta.url), "utf8"));',
      "for (const [name, message] of Object.entries(messages)) {",
      "  test(name, () => { throw new Error(message); });",
      "}",
      'test("healthy", () => {});',
      "",
    ].join("\n"),
  );
  await writeRunnerManifest(root, { lanes: { "registered-bound": { files: [{ path: file }] } } });
  const run = runRunnerSync(laneArgs(root, "registered-bound", statePath, resultsPath), {
    CI_RUNNER_REGISTERED_BOUND: registered,
  });
  assert.equal(run.status, 1);

  const results: unknown = JSON.parse(await readFile(resultsPath, "utf8"));
  assert(isRecord(results) && isRecord(results.counts));
  assert.equal(results.counts.failed, Object.keys(messages).length);
  assert.equal(results.counts.passed, 1);
  assert.deepEqual(results.issues, []);
  assert.match(run.stderr, /ENOENT before limit/);

  const diagnostics: unknown = JSON.parse(await readFile(`${statePath}.diagnostics.json`, "utf8"));
  assert(isRecord(diagnostics) && Array.isArray(diagnostics.failures));
  const [failedFile]: unknown[] = diagnostics.failures;
  assert(isRecord(failedFile) && Array.isArray(failedFile.tests));
  const subsequent: unknown[] = failedFile.tests;
  const rowFor = (name: keyof typeof messages) => {
    const row = subsequent.find((entry) => isRecord(entry) && entry.name === name);
    assert(isRecord(row), `missing diagnostics for ${name}`);
    return row;
  };
  for (const name of ["lf", "crlf", "rawCut"] as const) {
    const row = rowFor(name);
    assert.equal(row.message, undefined, `saved diagnostics kept the affected ${name} message`);
    assert.equal(typeof row.stack, "string");
  }
  assert.match(String(rowFor("endsAtBound").message), /\[env:CI_RUNNER_REGISTERED_BOUND\]/);
  assert.match(String(rowFor("startsAtBound").message), /ENOENT before limit/);
  assert.equal(rowFor("unrelated").message, messages.unrelated);
});

test("saved failure details include a direct cause position in the selected test file", async (t) => {
  const root = await createRunnerFixture(t);
  const { statePath, resultsPath } = runnerArtifactPaths(root, "cause-location");
  const file = "tests/integration/cause%20location.test.ts";
  const helper = 'export function resolverFailure() { return new Error("synthetic helper"); }\n';
  await writeFile(
    join(root, "tests/integration/cause location.test.ts"),
    [
      'import test from "node:test";',
      helper,
      'test("declared in helper", () => {',
      '  throw new Error("outer helper failed", { cause: resolverFailure() });',
      "});",
    ].join("\n"),
  );
  await writeFile(join(root, `${file}:51:52.ts`), helper);
  await writeFile(
    join(root, file),
    [
      'import test from "node:test";',
      'import { resolverFailure as fromSpacePath } from "./cause%20location.test.ts";',
      'import { resolverFailure as fromColonPath } from "./cause%2520location.test.ts:51:52.ts";',
      "",
      'function resolverFailure(message = "private nested synthetic detail") {',
      "  return new Error(message);",
      "}",
      "",
      'test("direct cause", () => {',
      '  throw new Error("outer request failed", { cause: resolverFailure() });',
      "});",
      'test("aggregate failure", () => {',
      '  throw new AggregateError([resolverFailure()], "outer workers failed");',
      "});",
      'test("message quotes a frame", () => {',
      '  const message = "private nested synthetic detail\\n    at quoted (" + import.meta.url + ":913:46)";',
      '  throw new Error("outer quoted frame", { cause: resolverFailure(message) });',
      "});",
      'test("same-looking URL", () => {',
      '  throw new Error("outer other URL failed", { cause: fromSpacePath() });',
      "});",
      'test("longer filename", () => {',
      '  throw new Error("outer longer filename failed", { cause: fromColonPath() });',
      "});",
      'test("nested failures", () => {',
      "  function emptyFailure() { return new Error(); }",
      "  const inner = resolverFailure();",
      "  const member = { message: inner.message, stack: inner.stack };",
      '  throw new AggregateError([member, resolverFailure(), emptyFailure()], "outer", {',
      '    cause: new Error("middle", { cause: inner }),',
      "  });",
      "});",
      'test("healthy control", () => {});',
      "",
    ].join("\n"),
  );
  await writeRunnerManifest(root, { lanes: { "cause-location": { files: [{ path: file }] } } });
  const run = runRunnerSync(laneArgs(root, "cause-location", statePath, resultsPath));
  assert.equal(run.status, 1);

  const resultText = await readFile(resultsPath, "utf8");
  const results: unknown = JSON.parse(resultText);
  assert(isRecord(results) && isRecord(results.counts));
  assert.equal(results.counts.failed, 7);
  assert.equal(results.counts.passed, 1);
  assert.deepEqual(results.issues, []);
  assert.doesNotMatch(
    `${resultText}\n${run.stderr}`,
    /causeLocation|nestedLocations|private nested synthetic detail/u,
  );

  const savedText = await readFile(`${statePath}.diagnostics.json`, "utf8");
  const saved: unknown = JSON.parse(savedText);
  assert(isRecord(saved) && Array.isArray(saved.failures) && saved.failures.length === 1);
  const [failure]: unknown[] = saved.failures;
  assert(isRecord(failure) && Array.isArray(failure.tests) && failure.tests.length === 7);
  const savedFailures: unknown[] = failure.tests;
  function failureNamed(name: string) {
    const row = savedFailures.find((entry) => isRecord(entry) && entry.name === name);
    assert(isRecord(row), `missing saved failure: ${name}`);
    return row;
  }
  const direct = failureNamed("direct cause");
  // The outer location still falls back to the test declaration for an encoded path.
  assert.equal(direct.line, 9);
  assert.deepEqual(direct.causeLocation, { line: 6, column: 10 });
  assert.deepEqual(failureNamed("message quotes a frame").causeLocation, direct.causeLocation);
  for (const name of [
    "aggregate failure",
    "declared in helper",
    "same-looking URL",
    "longer filename",
  ]) {
    assert.equal(failureNamed(name).causeLocation, undefined, name);
  }
  const nested = failureNamed("nested failures").nestedLocations;
  assert(Array.isArray(nested));
  assert.deepEqual(nested.slice(0, 2), [
    { path: ["cause", "cause"], line: 6, column: 10 },
    { path: [0], line: 6, column: 10 },
  ]);
  assert.deepEqual(nested[2], { path: [1], line: 6, column: 10 });
  assert.deepEqual(nested[3], { path: [2], line: 26, column: 36 });
  assert.doesNotMatch(savedText, /private nested synthetic detail/u);
});

test("reporter cause locations require a complete first frame at the capture bound", async () => {
  const file = "/repo/tests/integration/cause-location.test.ts";
  const frameStart = `\n    at lookup (${file}:4:`;
  function causeEnding(columnAndTail: string, charsBeforeBound: number) {
    const message = "x".repeat(16_384 - "Error: ".length - frameStart.length - charsBeforeBound);
    return { message, stack: `Error: ${message}${frameStart}${columnAndTail}` };
  }
  const incompleteTail = "\n    at other (" + "x".repeat(50);
  const causes = [
    {
      message: "check",
      stack: `AssertionError [ERR_ASSERTION]: check\n    at sample (${file}:4:12345)`,
    },
    { message: "typed", stack: `TypeError: typed\n    at ${file}:4:12345` },
    causeEnding("12345)", 1),
    causeEnding("123456789)", 1),
    causeEnding("12345)", 6),
    causeEnding(`12345)\r${incompleteTail}`, 6),
    causeEnding(`12345)${incompleteTail}`, 20),
  ];
  const events = causes.map((cause, index) => ({
    type: "test:fail",
    data: { file, entryFile: file, name: String(index), details: { error: { cause: { cause } } } },
  }));
  const positions: unknown[] = [];
  for await (const chunk of reporter(events)) {
    const parsed: unknown = JSON.parse(chunk);
    if (isRecord(parsed) && parsed.type === "test:fail" && isRecord(parsed.data)) {
      positions.push(parsed.data.causeLocation);
    }
  }
  const expected = { line: 4, column: 12345 };
  assert.deepEqual(positions, [
    expected,
    expected,
    undefined,
    undefined,
    expected,
    expected,
    expected,
  ]);
});

test("nested failure paths bound cycles, deep chains and wide aggregates", () => {
  const errors: unknown[] = [];
  const root = { errors };
  errors.push(root, { cause: root });
  errors.length = 1_000_000;
  errors[32] = { message: "outside the visit budget" };
  assert.deepEqual(
    nestedLocations(root, () => undefined),
    [{ path: [1] }],
  );

  let chain: unknown = {};
  for (let i = 0; i < 12; i++) {
    chain = { cause: chain };
  }
  const rows = nestedLocations(chain, () => undefined);
  assert.equal(rows?.length, 7);
  assert.deepEqual(rows?.at(-1)?.path, Array(8).fill("cause"));
});

test("reporter cause locations skip accessors and proxies", async () => {
  const file = "/repo/tests/integration/cause-location.test.ts";
  let reads = 0;
  const lazyCause = {
    message: "outer error",
    get cause() {
      reads += 1;
      return { stack: `    at lookup (${file}:1:2)` };
    },
  };
  const lazyStack = {
    message: "nested error",
    get stack() {
      reads += 1;
      return `    at lookup (${file}:1:2)`;
    },
  };
  const proxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor() {
        reads += 1;
        return { configurable: true, value: `    at lookup (${file}:1:2)` };
      },
    },
  );
  const native = new Error("custom");
  Object.defineProperty(native, "stack", {
    get() {
      reads++;
      throw new Error("unexpected stack read");
    },
  });
  const errors = [
    { message: "outer error", errors: [native, proxy] },
    lazyCause,
    { message: "outer error", cause: lazyStack },
    { message: "outer error", cause: proxy },
  ];
  const events = errors.map((cause) => ({
    type: "test:fail",
    data: { file, entryFile: file, name: "probe", details: { error: { cause } } },
  }));
  let wire = "";
  for await (const chunk of reporter(events)) {
    wire += chunk;
  }
  assert.equal(reads, 0);
  assert.doesNotMatch(wire, /causeLocation/u);

  const details = failureDetails(
    [
      { line: 4, column: 10, message: "untrusted extra field" },
      { line: 1_000_000, column: 10 },
      { line: 4, column: "10" },
      { line: 4, column: 10 },
    ].map((causeLocation, index) => ({
      type: "test:fail",
      data: {
        file: index === 3 ? "/repo/unselected.test.ts" : file,
        name: "wire",
        error: { message: "failure" },
        causeLocation,
        nestedLocations: [
          { path: [0, "cause"], ...causeLocation },
          { path: ["untrusted text"] },
          { path: [-1] },
          { path: Array(9).fill(0) },
        ],
      },
    })),
    file,
    [],
    "/repo",
  );
  assert.deepEqual(
    details?.tests.map((row) => row.nestedLocations),
    [
      [{ path: [0, "cause"], line: 4, column: 10 }],
      [{ path: [0, "cause"] }],
      [{ path: [0, "cause"] }],
      undefined,
    ],
  );
  assert.deepEqual(
    details?.tests.map((row) => row.causeLocation),
    [{ line: 4, column: 10 }, undefined, undefined, undefined],
  );
});

test("replacement readiness goes only to the failed attempt diagnostic output", async (t) => {
  const root = await createRunnerFixture(t);
  const { statePath, resultsPath } = runnerArtifactPaths(root, "replacement");
  const file = "tests/integration/replacement.test.mjs";
  const fixtureUrl = new URL(
    "../fixtures/ci-runner-replacement-readiness-child.ts",
    import.meta.url,
  );
  await writeFile(join(root, file), `import ${JSON.stringify(fixtureUrl.href)};\n`);
  await writeRunnerManifest(root, { lanes: { replacement: { files: [{ path: file }] } } });
  const run = runRunnerSync(laneArgs(root, "replacement", statePath, resultsPath));
  assert.equal(run.status, 1);
  const results = await readFile(resultsPath, "utf8");
  const details = failureDiagnostics(
    JSON.parse(await readFile(`${statePath}.diagnostics.json`, "utf8")),
  );
  assert.equal(
    details.detail.message,
    "Timed out waiting for replacement OpenShell revision replacement activation.",
  );
  assert.deepEqual(
    details.output.lines.filter((line) => line.includes("pending replacement")),
    ["diagnostic: Last completed pending replacement Compute decision: disconnected."],
  );
  for (const stream of [results, run.stdout, run.stderr, details.detail.stack]) {
    assert.doesNotMatch(stream, /Last completed pending replacement Compute decision|disconnected/);
  }
});

test("replacement observation accepts only a single bound read and the real pending outcome", async () => {
  // The Compute driver imports through its workspace package, the observer through source.
  const requireFromController = createRequire(
    new URL("../../apps/controller/package.json", import.meta.url),
  );
  const occ = await import(requireFromController.resolve("@openclaw-enterprise/occ"));
  assert.equal(occ.ActivationPendingError, ActivationPendingError);
  const pending = new ActivationPendingError("WORKSPACE_NODE_PENDING", "waiting");
  const revision = { id: "replacement" };
  const receipt = createReplacementNodeObservation();
  let reads = 0;
  const driver = receipt.wrap({
    async activateRevision(
      target: typeof revision,
      observations: readonly string[],
      reason: Error,
    ) {
      for (const observation of observations) {
        await observeWorkspaceNodeRead(target.id, async () => {
          reads++;
          // Exercise the runtime boundary where an older or unknown producer has no typed observation.
          Reflect.apply(recordWorkspaceNodeObservation, undefined, [observation]);
          return observation === "accepted";
        });
      }
      throw reason;
    },
  });
  for (const [values, expected] of [
    [[], "unavailable"],
    [["unknown value"], "unavailable"],
    [["disconnected", "disconnected"], "unavailable"],
    [
      ["connected without device-token authentication"],
      "connected without device-token authentication",
    ],
  ] as const) {
    receipt.begin(revision.id);
    const before = reads;
    await assert.rejects(
      driver.activateRevision(revision, values, pending),
      (error) => error === pending,
    );
    assert.equal(reads - before, values.length);
    assert.equal(receipt.finish(), expected);
  }
  receipt.begin(revision.id);
  const unrelated = Object.assign(new Error("waiting"), { code: pending.code });
  await assert.rejects(
    driver.activateRevision(revision, ["disconnected"], unrelated),
    (error) => error === unrelated,
  );
  assert.equal(receipt.finish(), "unavailable");
});
