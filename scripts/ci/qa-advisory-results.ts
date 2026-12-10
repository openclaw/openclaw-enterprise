import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { planEvent, requiredAdvisoryChecks } from "./qa-advisory.mjs";
import matrix from "./test-suites/qa-matrix.json" with { type: "json" };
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
  const selectors = matrix.files[0]!.ownership.selectors;
  const sources = selectors["console-secrets"].outcomes;
  const model = selectors["model-ui"].outcomes;
  const chat = "human and service HTTP turns and isolated conversations";
  const gateway = "Source authorization, native Gateway delivery and revision cleanup";
  // Shared deployment and cleanup identify the Agent but prove no feature.
  // Gateway workers stop their Agent and verify Secret removal inside the check.
  const features = new Map<string, { stage: string; path: string }[]>([
    ["http-chat", [{ stage: chat, path: selectors["http-chat"].scenario }]],
    [
      "agent-audit",
      [
        {
          stage: "authorized Agent reads and linked deployment audit records",
          path: selectors["agent-audit"].scenario,
        },
      ],
    ],
    [
      "console-secrets",
      [
        {
          stage: "Console Credential Source lifecycle and Configuration references",
          path: sources["source-binding"],
        },
        {
          stage: "Console Namespace deletion blockers",
          path: sources["namespace-deletion-blocker"],
        },
      ],
    ],
    [
      "model-ui",
      [
        {
          stage: "real model nonce, unauthenticated denial and exact identity",
          path: model["browser-reply"],
        },
        {
          stage: podman
            ? "dedicated configured-provider Source and real model turn"
            : "embedded configured-provider Source and real model turn",
          path: model["provider-change"],
        },
        {
          stage: "trusted native UI and live WebSocket model response",
          path: model["browser-reply"],
        },
      ],
    ],
    [
      "gateway-startup-credentials",
      [{ stage: gateway, path: selectors["gateway-startup-credentials"].scenario }],
    ],
    [
      "vault-gateway-startup-credentials",
      [{ stage: gateway, path: selectors["vault-gateway-startup-credentials"].scenario }],
    ],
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
  const agents = new Set<string>();
  for (const scenario of selection.scenarios) {
    const stages = features.get(scenario);
    if (!stages) {
      failures.add("The selected matrix case has no verification stages.");
      continue;
    }
    // The chat turn identifies both the deployed Agent and its peer. Every
    // other worker must use its own deployed Agent through the last check.
    const isChat = scenario === "http-chat";
    const ids = recorded.find(
      (row) => row.scenario === scenario && row.stage === (isChat ? chat : deployment),
    )?.agentIds;
    if (
      !Array.isArray(ids) ||
      ids.length !== (isChat ? 2 : 1) ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]+$/.test(id) || agents.has(id))
    ) {
      failures.add("The selected matrix case did not identify its own Agents.");
      continue;
    }
    for (const id of ids) {
      agents.add(id);
    }
    const worker = { cell: cell.cell, scenario };
    const path = stages.length === 1 ? stages[0]!.path : undefined;
    expected.push(
      { ...worker, path, stage: deployment, agentIds: [ids[0]] },
      ...stages.map((step) => ({ ...worker, ...step, agentIds: ids })),
    );
    if (!stages.some(({ stage }) => stage === gateway)) {
      expected.push(...ids.map((id) => ({ ...worker, path, stage: cleanup, agentIds: [id] })));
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
  const checks = "matrix" in job ? [] : requiredAdvisoryChecks(job.lane);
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
    for (const item of checks) {
      if (item.file !== path) {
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
