import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { planEvent } from "./qa-advisory.mjs";
import { isRecord, optionalRecord } from "./records.ts";
import { defaultManifestPath, loadRunnerManifest, selectLane } from "./runner-inputs.ts";
import { selectQaMatrix } from "../../tests/helpers/qa-selection.mjs";

type Row = Record<string, unknown>;
type Invocation = ReturnType<typeof planEvent>["invocations"][number];

const env = process.env;

function readReport(path: string): Row {
  try {
    return optionalRecord(JSON.parse(readFileSync(join(env.RUNNER_TEMP!, path), "utf8"))) ?? {};
  } catch {
    // Neither the parser diagnostic nor a report field may reach the job summary.
    return {};
  }
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) && value.every(isRecord) ? value : [];
}

function passed(result: Row, total: number) {
  return (
    result.status === "passed" &&
    isDeepStrictEqual(result.issues, []) &&
    isDeepStrictEqual(result.counts, { total, passed: total, failed: 0, skipped: 0, todo: 0 })
  );
}

function matches(job: Invocation) {
  return (
    job.lane === env.CI_SELECTED_LANE &&
    job.file === env.CI_SELECTED_TEST_FILE &&
    job.podman === (env.OCC_TEST_QA_CONTAINER_ENGINE === "podman") &&
    (!("matrix" in job) ||
      (job.matrix.installation === env.OCC_TEST_QA_INSTALLATION &&
        job.matrix.preset === env.OCC_TEST_QA_PRESET &&
        job.matrix.scenarios === env.OCC_TEST_QA_SCENARIOS))
  );
}

function checkMatrix(tests: Row[], podman: boolean, failures: Set<string>) {
  const report = readReport("qa-matrix-evidence/matrix.json");
  const selection = selectQaMatrix();
  const [cell] = selection.cells;
  if (
    !cell ||
    selection.cells.length !== 1 ||
    report.scope !== "partial:selected" ||
    !isDeepStrictEqual(report.selection, selection.cells) ||
    !isDeepStrictEqual(report.executionFilters, [])
  ) {
    failures.add("The matrix report does not match the requested cell and selectors.");
    return;
  }

  const recorded = rows(report.outcomes);
  const deployment = "preset deployment and supported authentication";
  const cleanup = "ordinary Agent cleanup";
  const gateway = "Source authorization, native Gateway delivery and revision cleanup";
  // Gateway cases stop their Agent and verify Secret removal inside the feature stage.
  const features = new Map([
    ["agent-audit", ["authorized Agent reads and linked deployment audit records", cleanup]],
    [
      "console-secrets",
      [
        "Console Credential Source lifecycle, Configuration references and Namespace deletion blockers",
        cleanup,
      ],
    ],
    [
      "model-ui",
      [
        "real model nonce, unauthenticated denial and exact identity",
        podman
          ? "dedicated configured-provider Source and real model turn"
          : "embedded configured-provider Source and real model turn",
        "trusted native UI and live WebSocket model response",
        cleanup,
      ],
    ],
    ["gateway-startup-credentials", [gateway]],
    ["vault-gateway-startup-credentials", [gateway]],
  ]);
  const expected: Row[] = [
    {
      cell: cell.installation,
      stage: "shipped startup, default Namespace, presets and both plugin catalogs",
    },
    { cell: cell.cell, stage: "check preset prerequisites" },
  ];
  if (selection.browser) {
    expected.push({ cell: cell.installation, stage: "authenticated console login" });
  }
  for (const scenario of selection.scenarios) {
    if (scenario === "http-chat") {
      // Link deployment and both cleanups to the actual conversation. Two
      // passes for the same Agent cannot prove that its peer stopped.
      const chat = { cell: cell.cell, scenario, path: "agent/chat" };
      const stage = "human and service HTTP turns and isolated conversations";
      const ids = recorded.find(
        (row) => row.scenario === scenario && row.stage === stage,
      )?.agentIds;
      if (
        !Array.isArray(ids) ||
        ids.length !== 2 ||
        ids[0] === ids[1] ||
        ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id))
      ) {
        failures.add("HTTP chat did not identify two distinct Agents.");
        continue;
      }
      expected.push(
        { ...chat, stage: deployment, agentIds: [ids[0]] },
        { ...chat, stage, agentIds: ids },
        ...ids.map((id) => ({ ...chat, stage: cleanup, agentIds: [id] })),
      );
      continue;
    }
    const stages = features.get(scenario);
    if (!stages) {
      failures.add("The selected matrix case has no verification stages.");
      continue;
    }
    for (const stage of [deployment, ...stages]) {
      expected.push({ cell: cell.cell, scenario, stage });
    }
  }

  // Workers finish in any order. A passing setup or a sibling's stage cannot
  // replace a missing feature stage, even if the parent test passed.
  const keys = (entries: Row[]) =>
    entries
      .map(({ cell, scenario, path, stage, agentIds }) =>
        JSON.stringify([cell, scenario, path, stage, agentIds]),
      )
      .sort();
  if (
    recorded.some((row) => row.outcome !== "passed") ||
    !isDeepStrictEqual(keys(recorded), keys(expected))
  ) {
    failures.add("Matrix stages failed, were missing or ran an unexpected number of times.");
  }
  const titles = [...selection.scenarios, ...expected.map((row) => row.stage)];
  const observed = tests.map((test) => test.name).filter((name) => titles.includes(name));
  if (!isDeepStrictEqual(observed.sort(), titles.sort())) {
    failures.add(
      "The runner did not confirm all selected matrix cases and stages exactly as planned.",
    );
  }
}

function checkLane(job: Invocation, sha: string) {
  const { lane, issues } = selectLane(
    loadRunnerManifest(defaultManifestPath, undefined),
    job.lane,
    job.file || undefined,
  );
  if (!lane || issues.length) {
    throw new Error("Invalid lane");
  }

  const failures = new Set<string>();
  const result = readReport(`results/${job.lane}.json`);
  const files = rows(result.files);
  if (
    result.version !== 1 ||
    result.command !== "run" ||
    result.sourceSha !== sha ||
    result.lane !== job.lane ||
    result.scope !== (job.file ? "focused" : "full") ||
    result.testName !== undefined ||
    result.exitCode !== 0 ||
    !passed(
      result,
      files.reduce((sum, file) => sum + rows(file.tests).length, 0),
    ) ||
    files.length !== lane.files.length
  ) {
    failures.add("The lane did not pass with the selected source and files.");
  }
  if (optionalRecord(result.cleanup)?.status !== "passed") {
    failures.add("The lane has no successful cleanup result.");
  }
  for (const { path, expectedTests } of lane.files) {
    const [file, extra] = files.filter((entry) => entry.path === path);
    if (!file || extra) {
      failures.add(`Missing or repeated file result for ${path}.`);
      continue;
    }
    const tests = rows(file.tests);
    if (
      !passed(file, tests.length) ||
      file.nodeExitCode !== 0 ||
      tests.some((test) => test.status !== "passed")
    ) {
      failures.add(`Not all tests passed in ${path}.`);
    }
    if (optionalRecord(file.cleanup)?.status !== "passed") {
      failures.add(`File cleanup did not pass for ${path}.`);
    }
    const required = new Set(expectedTests);
    for (const item of job.cases) {
      if (item.file !== path || item.kind === "selector") {
        continue;
      }
      required.add(item.name);
    }
    for (const name of required) {
      if (tests.filter((test) => test.name === name).length !== 1) {
        failures.add(`Missing or repeated required case in ${path} — ${name}.`);
      }
    }
    if ("matrix" in job) {
      checkMatrix(tests, job.podman, failures);
    }
  }

  return failures;
}

function summarize() {
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, "utf8"));
  const plan = planEvent(event, env);
  const [job, other] = plan.invocations.filter(matches);
  const { GITHUB_SHA: sha = "", GITHUB_RUN_ID: run = "", GITHUB_RUN_ATTEMPT: attempt = "" } = env;
  if (
    !job ||
    other ||
    plan.paths.join(",") !== env.CI_ADVISORY_PATHS ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    !/^\d+$/.test(run) ||
    !/^\d+$/.test(attempt)
  ) {
    throw new Error("Missing job identity");
  }
  const failures = checkLane(job, sha);
  const config =
    "matrix" in job
      ? `${job.matrix.installation}/${job.matrix.preset}/${job.matrix.scenarios}`
      : job.file || job.lane;
  const lines = [
    "### Selected QA Advisory evidence",
    `Run ${run}, attempt ${attempt}, \`${sha}\``,
    `${job.lane} · ${config}${job.podman ? " · Podman" : ""}`,
    "",
    "This job reports selected checks only. Other jobs can contribute to the same scenario.",
    "",
  ];
  const paths = new Set(job.cases.flatMap((item) => item.paths));
  if (failures.size) {
    process.exitCode = 1;
    lines.push(
      `The evidence is incomplete for ${[...paths].join(", ")}.`,
      "",
      ...[...failures].map((message) => `- ${message}`),
    );
    return lines.join("\n") + "\n";
  }
  lines.push("| Selected path | Cases | Supporting checks |", "| --- | ---: | ---: |");
  for (const path of paths) {
    const selected = job.cases.filter((item) => item.paths.includes(path));
    const cases = selected.filter(
      (item) => item.kind === "case" || item.kind === "selector",
    ).length;
    lines.push(`| ${path} | ${cases} | ${selected.length - cases} |`);
  }
  return lines.join("\n") + "\n";
}

let summary: string;
try {
  summary = summarize();
} catch {
  summary = "No Advisory evidence recorded. The selection or job identity is invalid.\n";
  process.exitCode = 1;
}
appendFileSync(env.GITHUB_STEP_SUMMARY!, summary);
