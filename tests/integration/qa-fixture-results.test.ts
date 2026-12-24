import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENT_AUDIT_PROJECTION_VERSION,
  type AgentAuditEntry,
  type AgentAuditPage,
} from "../../packages/contracts/src/index.ts";
import { assertLinkedAgentAudit } from "../helpers/qa-agent-audit.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { readWorkflow, workflowCondition } from "./full-integration-workflow-fixture.ts";

test("Advisory paths require the selected outcomes and cleanup from the same job", async (t) => {
  const { selectQaMatrix } = await import("../helpers/qa-selection.mjs");
  const directory = await temporaryDirectory(t, "qa-advisory-results-");
  const summary = join(directory, "summary.md");
  const event = join(directory, "event.json");
  const report = join(directory, "qa-matrix-evidence/matrix.json");
  const matrixFile = "tests/integration/qa-matrix-real.test.mjs";
  const compose = "tests/integration/local-first-agent-openshell-real.test.mjs";
  const wrapper = "tests/integration/local-first-agent-openshell-k3d-real.test.mjs";
  const matrix = {
    OCC_TEST_QA_INSTALLATION: "compose",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_SCENARIOS: "console-secrets",
  };
  const sha = "c".repeat(40);
  const source = "credentials/manage-source";
  const deletion = "installation/remove-namespace";
  const marker = "private error text";
  await mkdir(join(directory, "results"));
  await mkdir(join(directory, "qa-matrix-evidence"));

  async function check(
    request:
      | string
      | { path: string; configuration: string }
      | { event: { schedule: string }; paths: string; index: number },
    names: string[],
    status: 0 | 1 | "wrong-row",
    overrides: Record<string, unknown> = {},
    file = matrixFile,
    fileOverrides: Record<string, unknown> = {},
  ) {
    let lane: "qa-matrix" | "dev-up-k3d" | "openshell" | "gateway-routing" =
      file === matrixFile ? "qa-matrix" : "dev-up-k3d";
    if (file === compose || file === wrapper) {
      lane = "openshell";
    } else if (file.endsWith("oidc-agent-chat-k3d-real.test.ts")) {
      lane = "gateway-routing";
    }
    const podman = file === matrixFile && matrix.OCC_TEST_QA_PRESET === "OpenClaw";
    // The OIDC schedule scenario shares the runtime image with an OpenShell job.
    const jobs = {
      "qa-matrix": podman ? "podman" : "qa",
      openshell: "openshell",
      "gateway-routing": "oidc-agent-chat",
      "dev-up-k3d": "local-installation",
    };
    const counts = { total: names.length, passed: names.length, failed: 0, skipped: 0, todo: 0 };
    const passed = { status: "passed", counts, cleanup: { status: "passed" }, issues: [] };
    const result = {
      version: 1,
      command: "run",
      sourceSha: sha,
      lane,
      scope: podman ? "full" : "focused",
      exitCode: 0,
      ...passed,
      files: [
        {
          path: file,
          ...passed,
          nodeExitCode: 0,
          tests: names.map((name) => ({ name, status: "passed" })),
          ...fileOverrides,
        },
      ],
      ...overrides,
    };
    await writeFile(join(directory, `results/${lane}.json`), JSON.stringify(result));
    const selection = typeof request === "string" ? { path: request } : request;
    const merge = "configuration" in selection;
    const scheduled = "event" in selection;
    const paths = scheduled ? selection.paths : selection.path;
    const sender = { login: "maintainer", type: "User" };
    const repository = "openclaw/openclaw-enterprise";
    const dispatch = merge
      ? { sender, inputs: { merge_sha: sha, paths: `${paths}@${selection.configuration}` } }
      : { inputs: { paths } };
    await writeFile(event, JSON.stringify(scheduled ? selection.event : dispatch));
    await writeFile(summary, "");
    const options = {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8" as const,
      timeout: 5000,
      env: {
        RUNNER_TEMP: directory,
        GITHUB_REF: "refs/heads/main",
        GITHUB_EVENT_NAME: scheduled ? "schedule" : "workflow_dispatch",
        GITHUB_EVENT_PATH: event,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_SHA: sha,
        GITHUB_RUN_ID: "12",
        GITHUB_RUN_ATTEMPT: merge ? "1" : "3",
        ...(merge
          ? {
              GITHUB_WORKFLOW: "Merge QA",
              GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/qa-merge.yml@refs/heads/main`,
              GITHUB_WORKFLOW_SHA: sha,
              GITHUB_REPOSITORY: repository,
              GITHUB_REF_PROTECTED: "true",
              GITHUB_ACTOR: sender.login,
              GITHUB_TRIGGERING_ACTOR: sender.login,
            }
          : {}),
        GITHUB_JOB: jobs[lane],
        CI_QA_INDEX: scheduled ? String(selection.index) : "0",
        CI_SHARED_RUNTIME: String(lane === "gateway-routing"),
        CI_SELECTED_LANE: lane,
        CI_SELECTED_TEST_FILE: podman ? "" : file,
        CI_ADVISORY_PATHS: paths,
        ...(file === matrixFile ? matrix : {}),
        ...(podman
          ? { OCC_TEST_QA_CONTAINER_ENGINE: "podman", OCC_TEST_QA_SANDBOX_DRIVER: "openshell" }
          : {}),
      },
    };
    if (merge) {
      const output = join(directory, "selection.txt");
      await writeFile(output, "");
      const row = spawnSync(process.execPath, ["scripts/ci/qa-matrix-jobs.mjs"], {
        ...options,
        env: { ...options.env, CI_QA_REQUEST: "advisory", GITHUB_OUTPUT: output },
      });
      assert.ifError(row.error);
      assert.equal(row.status, status === "wrong-row" ? 1 : 0, row.stderr);
      assert.equal(
        await readFile(output, "utf8"),
        status === "wrong-row" ? "" : `lane=${lane}\nfile=${file}\n`,
      );
    }
    const command = spawnSync(process.execPath, ["scripts/ci/qa-advisory-results.ts"], options);
    assert.ifError(command.error);
    const text = await readFile(summary, "utf8");
    assert.equal(command.status, status === "wrong-row" ? 1 : status, text + command.stderr);
    assert.ok(!(command.stdout + command.stderr + text).includes(marker));
    if (status === "wrong-row") {
      assert.match(text, /No Advisory evidence recorded/);
      return text;
    }
    assert.ok(text.includes(`Run 12, attempt ${options.env.GITHUB_RUN_ATTEMPT}`));
    assert.equal(text.includes("evidence is incomplete"), status !== 0);
    return text;
  }

  // Both results share one selector. Running its parent does not establish the
  // feature stage or allow a request for one outcome to claim its sibling.
  const cell = "compose/Codex";
  const scenario = "console-secrets";
  const suite = "shipped installations: canonical QA matrix";
  const startup = {
    cell: "compose",
    stage: "shipped startup, default Namespace, presets and both plugin catalogs",
  };
  const preset = { cell, stage: "check preset prerequisites" };
  const sourceAgent = { cell, scenario, agentIds: ["source-agent"] };
  const outcomes = [
    startup,
    { cell: "compose", stage: "authenticated console login" },
    preset,
    { ...sourceAgent, stage: "preset deployment and supported authentication" },
    {
      ...sourceAgent,
      path: source,
      stage: "Console Credential Source lifecycle and Configuration references",
    },
    { ...sourceAgent, path: deletion, stage: "Console Namespace deletion blockers" },
    { ...sourceAgent, stage: "ordinary Agent cleanup" },
  ].map((entry) => ({ ...entry, outcome: "passed" }));
  const names = [suite, scenario, ...outcomes.map(({ stage }) => stage)];
  const evidence = {
    scope: "partial:selected",
    selection: selectQaMatrix(matrix).cells,
    executionFilters: [],
    outcomes,
  };
  await check(source, names, 1);
  await writeFile(report, JSON.stringify(evidence));
  const single = await check(source, names, 0);
  assert.ok(single.includes(source) && !single.includes(deletion));
  // Both cells own this path at index zero when requested alone. The Compose
  // row must never start or receive credit for a Kubernetes request.
  const merge = { path: source, configuration: cell };
  const accepted = await check(merge, names, 0);
  assert.ok(accepted.includes(source) && accepted.includes(cell) && !accepted.includes(deletion));
  await check({ ...merge, configuration: "kubernetes/Codex" }, names, "wrong-row");
  const incomplete = await check(merge, names, 1, { cleanup: undefined });
  assert.match(incomplete, /no successful cleanup result/);
  const shared = await check(`${source},${deletion}`, names, 0);
  assert.ok(shared.includes(source) && shared.includes(deletion));
  await check(source, names.slice(0, -1), 1);
  await check(source, [...names, scenario], 1);
  await check(source, names, 1, { sourceSha: "a".repeat(40) });
  await check(source, names, 1, { cleanup: { status: "failed", error: marker } });
  for (const changes of [
    { selection: [] },
    { outcomes: outcomes.filter(({ stage }) => !stage.startsWith("Console Credential")) },
    {
      outcomes: outcomes.map((row) =>
        row.stage.startsWith("Console Namespace") ? { ...row, path: source } : row,
      ),
    },
    { outcomes: [...outcomes.slice(0, -1), { ...outcomes.at(-1), agentIds: ["different-agent"] }] },
    { outcomes: [...outcomes, outcomes.at(-1)] },
    { outcomes: [...outcomes, { cell, stage: marker, outcome: "failed" }] },
  ]) {
    await writeFile(report, JSON.stringify({ ...evidence, ...changes }));
    await check(source, names, 1);
  }

  // A passing selector alone cannot prove chat. Deployment, the private
  // conversation and both Agent cleanups belong to the same path and cell.
  const chat = "agent/chat";
  const selector = "http-chat";
  const primary = "agent-primary";
  const peer = "agent-peer";
  const cleanup = "ordinary Agent cleanup";
  const worker = [
    { stage: "preset deployment and supported authentication", agentIds: [primary] },
    { stage: "human and service HTTP turns and isolated conversations", agentIds: [primary, peer] },
    { stage: cleanup, agentIds: [peer] },
    { stage: cleanup, agentIds: [primary] },
  ].map((row) => ({ ...row, cell, scenario: selector, path: chat, outcome: "passed" }));
  const setup = [startup, preset].map((row) => ({ ...row, outcome: "passed" }));
  const chatNames = [
    suite,
    selector,
    startup.stage,
    preset.stage,
    ...worker.map((row) => row.stage),
  ];
  matrix.OCC_TEST_QA_SCENARIOS = selector;
  const checkChat = async (rows: unknown[], status: 0 | 1) => {
    await writeFile(
      report,
      JSON.stringify({
        ...evidence,
        selection: selectQaMatrix(matrix).cells,
        outcomes: [...setup, ...rows],
      }),
    );
    await check(chat, chatNames, status);
    assert.ok(!(await readFile(summary, "utf8")).includes(primary));
  };
  await checkChat(worker, 0);
  await checkChat(
    worker.map((row) => ({ ...row, path: undefined })),
    1,
  );
  await checkChat([...worker.slice(0, -1), { ...worker.at(-1), path: "agent/deploy" }], 1);
  await checkChat(worker.slice(0, -1), 1);
  // Matching stage counts cannot substitute a sibling or clean the same Agent twice.
  for (const agentIds of [undefined, [peer], ["unrelated"]]) {
    await checkChat([...worker.slice(0, -1), { ...worker.at(-1), agentIds }], 1);
  }
  await checkChat([{ ...worker[0], agentIds: [peer] }, ...worker.slice(1)], 1);
  await checkChat(
    [worker[0], { ...worker[1], agentIds: [primary, primary] }, ...worker.slice(2)],
    1,
  );

  // Podman shares a dedicated Agent across the provider change and browser
  // reply. An embedded turn or a second chat step cannot prove the change.
  const model = "model-ui";
  const provider = "agent/switch-model";
  matrix.OCC_TEST_QA_PRESET = "OpenClaw";
  matrix.OCC_TEST_QA_SCENARIOS = model;
  const modelCell = "compose/OpenClaw";
  const modelAgent = { cell: modelCell, scenario: model, agentIds: ["model-agent"] };
  const modelOutcomes = [
    startup,
    { cell: "compose", stage: "authenticated console login" },
    { ...preset, cell: modelCell },
    { ...modelAgent, stage: "preset deployment and supported authentication" },
    {
      ...modelAgent,
      path: chat,
      stage: "real model nonce, unauthenticated denial and exact identity",
    },
    {
      ...modelAgent,
      path: provider,
      stage: "dedicated configured-provider Source and real model turn",
    },
    { ...modelAgent, path: chat, stage: "trusted native UI and live WebSocket model response" },
    { ...modelAgent, stage: cleanup },
  ].map((row) => ({ ...row, outcome: "passed" }));
  for (const replacement of [
    {},
    { path: chat },
    { stage: "embedded configured-provider Source and real model turn" },
  ]) {
    const rows = modelOutcomes.map((row) =>
      row.stage.startsWith("dedicated ") ? { ...row, ...replacement } : row,
    );
    await writeFile(
      report,
      JSON.stringify({ ...evidence, selection: selectQaMatrix(matrix).cells, outcomes: rows }),
    );
    const summary = await check(
      provider,
      [suite, model, ...rows.map((row) => row.stage)],
      Object.keys(replacement).length ? 1 : 0,
    );
    assert.ok(!summary.includes(chat));
  }

  // Selecting the schedule still requires all checks on the shared browser.
  // A passing top-level access check cannot stand in for a missing child.
  const oidc = "tests/integration/oidc-agent-chat-k3d-real.test.ts";
  const children = [
    "OIDC owner creates an Agent and a shared operator chats without administrative access",
    "OIDC enrolls and recognizes returning Console users",
    "Linked password and OIDC sign-ins share one native profile",
    "A shared OIDC operator creates and removes a paused automation",
    "A shared OIDC operator stops and resumes native chat",
    "Gateway replacement preserves both OIDC profiles and message attribution",
  ];
  const schedule = "automation/manage-schedule";
  const scheduleOnly = await check(schedule, children, 0, {}, oidc);
  assert.ok(scheduleOnly.includes(schedule) && !scheduleOnly.includes(chat));
  await check(schedule, children.slice(0, -1), 1, {}, oidc);
  await check(
    schedule,
    children.filter((name) => !name.includes("automation")),
    1,
    {},
    oidc,
  );

  // A mixed file still has to complete every required case, including those
  // outside the requested path. An extra pass cannot cover a missing title.
  const file = "tests/integration/dev-up-k3d-refusals-real.test.ts";
  const install = "dev-up refuses mismatched image selections before creating a cluster";
  const deny = "dev-up refuses gateway trust when Kubernetes does not enforce NetworkPolicy";
  const first = await check("installation/initialize", [install, deny], 0, {}, file);
  assert.ok(!first.includes("network/enforce-egress"));
  await check("installation/initialize", [install, install], 1, {}, file);
  await check("installation/initialize", [install, deny], 1, {}, file, { cleanup: null });
  await check("installation/initialize", [install, deny], 1, {}, file, {
    tests: [
      { name: install, status: "passed" },
      { name: deny, status: "skipped" },
    ],
  });

  // The hosted Kubernetes wrapper creates a fresh installation. Its audit
  // reader must link the replacement turn as well as the first one.
  const { default: openShell } = await import("../../scripts/ci/test-suites/openshell.json", {
    with: { type: "json" },
  });
  const sharedChecks = openShell.files.find((entry) => entry.path === compose);
  const support = Object.keys(sharedChecks!.ownership.supportingChecks!);
  const live = [
    "a local Kubernetes installer can deploy and reuse an Agent but cannot replace its key after external changes",
    "staged native OpenClaw redeployment resumes the same session with retained files and required-worker execution",
  ];
  const audit = [
    ...live,
    "the first native worker reads its workspace and runs exec",
    "dedicated OpenClaw links HTTP turns in the same session to their saved messages",
    ...["first", "replacement"].flatMap((stage) => [
      `dedicated OpenClaw links the saved message to the turn on the ${stage} revision`,
      `dedicated OpenClaw answers chat and records its model response on the ${stage} revision`,
    ]),
  ];
  await check("observability/trace-audit", [...support, ...audit], 0, {}, wrapper);
  await check("observability/trace-audit", [...support, ...audit.slice(0, -1)], 1, {}, wrapper);
  await check("observability/trace-audit", audit, 1, {}, wrapper);
  const diagnose = await check("agent/diagnose", [...support, ...live], 0, {}, compose);
  assert.ok(diagnose.includes("| agent/diagnose | 0 | 11 |"));
  await check("agent/diagnose", live, 1, {}, compose);

  // The scheduled jobs keep both installations and the Kubernetes audit checks.
  // Only Mandatory runs the shared First Agent checks automatically.
  const { planEvent } = await import("../../scripts/ci/qa-advisory.mjs");
  const { advisoryJobs } = await import("../../scripts/ci/qa-matrix-jobs.mjs");
  const cron = { schedule: "17 */6 * * *" };
  const plan = planEvent(cron, { GITHUB_EVENT_NAME: "schedule" });
  const openShellJobs: typeof plan.invocations = advisoryJobs(plan.invocations).jobs.openshell;
  for (const [path, titles] of [
    [compose, live],
    [wrapper, audit],
  ] as const) {
    const index = openShellJobs.findIndex((job) => job.file === path);
    assert.ok(index >= 0, path);
    const request = { event: cron, paths: plan.paths.join(","), index };
    const planned = openShellJobs[index]!.cases.map(({ name }) => name);
    assert.deepEqual(planned.sort(), [...titles].sort());
    await check(request, titles, 0, {}, path);
    const missing = await check(request, titles.slice(0, -1), 1, {}, path);
    assert.ok(missing.includes(titles.at(-1)!));
    const repeated = await check(request, [...titles, ...support], 1, {}, path);
    for (const name of support) {
      assert.ok(repeated.includes(`Unexpected scheduled case in ${path} — ${name}`));
    }
  }
});

test("Advisory timing distinguishes failed cleanup, skipped work and missing evidence", async (t) => {
  const directory = await temporaryDirectory(t, "qa-phase-timing-");
  const script = fileURLToPath(new URL("../../scripts/ci/qa-phase-timing.ts", import.meta.url));
  const summary = join(directory, "summary.md");
  const marker = "private diagnostic";
  async function receipt(name: string, changes: Record<string, string>, expectedStatus = 1) {
    const path = join(directory, name + ".json");
    const child = spawnSync(process.execPath, [script, "summarize", path], {
      encoding: "utf8",
      env: {
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_SHA: "b".repeat(40),
        GITHUB_JOB: "openshell",
        QA_JOB_INDEX: "3",
        QA_LANE: "openshell",
        QA_SELECTION: "advisory",
        QA_ENTRY_NS: "1000000",
        QA_RUN_NS: "3000000",
        QA_CLEANUP_NS: "8000000",
        QA_CLEANUP_END_NS: "11000000",
        QA_SETUP_OUTCOME: "success",
        QA_RUN_OUTCOME: "success",
        QA_CLEANUP_OUTCOME: "success",
        QA_VERIFY_OUTCOME: "success",
        QA_ACTION_OUTCOME: "success",
        ...changes,
      },
      timeout: 5_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, expectedStatus, child.stderr);
    const json = await readFile(path, "utf8");
    assert.ok((await readFile(summary, "utf8")).includes(json));
    assert.ok(!json.includes(marker));
    return JSON.parse(json);
  }

  const passed = await receipt("passed", {}, 0);
  assert.equal(passed.result, "success");
  assert.equal(passed.complete, true);
  assert.equal(passed.jobIndex, 3);
  assert.equal(passed.phases.run.elapsedMs, 5);
  const partial = await receipt("partial", {
    QA_SETUP_OUTCOME: "failure",
    QA_RUN_OUTCOME: "skipped",
    QA_CLEANUP_OUTCOME: "failure",
    QA_VERIFY_OUTCOME: marker,
  });
  assert.equal(partial.result, "failure");
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.phases.setup, { elapsedMs: 2, outcome: "failure" });
  assert.deepEqual(partial.phases.run, { elapsedMs: null, outcome: "skipped" });
  assert.deepEqual(partial.phases.cleanup, { elapsedMs: 3, outcome: "failure" });

  // Successful steps cannot replace verification or repair a reversed clock.
  assert.equal((await receipt("unverified", { QA_VERIFY_OUTCOME: "" })).result, "incomplete");
  const reversed = await receipt("reversed", { QA_CLEANUP_END_NS: "7000000" });
  assert.equal(reversed.result, "incomplete");
  assert.equal(reversed.phases.cleanup.elapsedMs, null);
});

test("QA matrix summary refuses malformed evidence without printing its contents", async (t) => {
  const directory = await temporaryDirectory(t, "qa-summary-");
  const evidenceDirectory = join(directory, "qa-matrix-evidence");
  const summary = join(directory, "summary.md");
  const existingSummary = "Previous summary content.\n";
  const marker = "invented report text";
  const script = fileURLToPath(new URL("../../scripts/ci/qa-matrix-summary.ts", import.meta.url));
  await mkdir(evidenceDirectory);
  await writeFile(summary, existingSummary);

  const malformedEvidence: [name: string, evidence: string][] = [
    ["invalid JSON", `not JSON: ${marker}`],
    ["missing selection", JSON.stringify({ scope: marker, outcomes: [] })],
    [
      "invalid scenario list",
      JSON.stringify({
        scope: marker,
        selection: [{ cell: "compose/Codex", scenarios: "model-ui", unselected: [] }],
        outcomes: [],
      }),
    ],
    ["null report", "null"],
  ];
  for (const [name, evidence] of malformedEvidence) {
    await t.test(name, async () => {
      await writeFile(join(evidenceDirectory, "matrix.json"), evidence);
      const child = spawnSync(process.execPath, [script], {
        encoding: "utf8",
        env: { RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summary },
        timeout: 5_000,
      });
      assert.ifError(child.error);
      assert.equal(child.status, 1);
      assert.equal(child.stdout, "");
      assert.equal(
        child.stderr,
        "Malformed QA matrix evidence: expected a JSON report with scope, selection, and outcomes.\n",
      );
      assert.equal(await readFile(summary, "utf8"), existingSummary);
    });
  }
});

test("QA matrix summary distinguishes an initial snapshot from recorded outcomes", async (t) => {
  const { createQaReport } = await import("../helpers/qa-report.mjs");
  const directory = await temporaryDirectory(t, "qa-summary-");
  const evidenceDirectory = join(directory, "qa-matrix-evidence");
  const script = fileURLToPath(new URL("../../scripts/ci/qa-matrix-summary.ts", import.meta.url));
  await mkdir(evidenceDirectory);

  async function summarize(name: string) {
    const summary = join(directory, name);
    const child = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: { RUNNER_TEMP: directory, GITHUB_STEP_SUMMARY: summary },
      timeout: 5_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0);
    assert.equal(child.stderr, "");
    return readFile(summary, "utf8");
  }

  assert.match(await summarize("missing.md"), /No scenario results were produced/);

  const { stage, save } = createQaReport(join(evidenceDirectory, "matrix.json"), {
    scope: "partial",
    selection: [{ cell: "compose/Codex", scenarios: ["model-ui"], unselected: [] }],
  });
  await save();
  const initial = await summarize("initial.md");
  assert.match(initial, /Scope: partial/);
  assert.match(initial, /compose\/Codex \| model-ui \| none/);
  assert.match(initial, /No stage outcomes were recorded/);
  assert.doesNotMatch(initial, /Stages absent from this table/);
  assert.doesNotMatch(initial, /\| Cell \| Scenario \| Stage \| Outcome \|/);

  await stage(t, "compose/Codex", "synthetic stage", () => true, "model-ui");
  const populated = await summarize("populated.md");
  assert.match(populated, /compose\/Codex \| model-ui \| synthetic stage \| passed/);
  assert.doesNotMatch(populated, /No stage outcomes were recorded/);
});

test("Full QA exposes only fixed failure labels and keeps blocked work separate", async (t) => {
  const directory = await temporaryDirectory(t, "qa-failure-");
  const evidence = join(directory, "qa-matrix-evidence");
  const output = join(directory, "output");
  const summary = join(directory, "summary");
  const workflow = await readWorkflow("ci");
  const observer = workflow.jobs["qa-matrix"]?.steps?.find((step) => step.id === "snapshot");
  assert.ok(observer && typeof observer.run === "string");
  const command = observer.run;
  assert.equal(observer["continue-on-error"], true);
  // Release jobs can check out an older script that only knows the advisory format.
  const context = {
    failure: () => true,
    steps: { initial: { outputs: { fresh: "true" } }, lane: { outcome: "failure" } },
  };
  assert.equal(workflowCondition(observer.if, { ...context, inputs: { source_sha: "" } }), true);
  assert.equal(
    workflowCondition(observer.if, { ...context, inputs: { source_sha: "older" } }),
    false,
  );
  const marker = "private report text\n::warning::unexpected command";
  const deployment = "preset deployment and supported authentication";
  const row = (stage: string, outcome: string) => ({
    cell: "compose/OpenClaw",
    scenario: "model-ui",
    stage,
    outcome,
    reason: marker,
  });
  const report = (outcomes: unknown[]) =>
    JSON.stringify({
      scope: "partial:selected",
      selection: [{ cell: "compose/OpenClaw", scenarios: ["model-ui"], unselected: [] }],
      outcomes,
    });
  await mkdir(evidence);
  await writeFile(summary, "existing summary\n");

  async function check(expected: string) {
    await writeFile(output, "");
    const child = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", command], {
      cwd: new URL("../../", import.meta.url),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        RUNNER_TEMP: directory,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
      timeout: 5000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout + child.stderr, "");
    assert.equal(await readFile(output, "utf8"), `stages=${expected}\n`);
    assert.equal(await readFile(summary, "utf8"), "existing summary\n");
  }

  // A blocked deployment must not obscure the actual failures or imply a cause.
  const path = join(evidence, "matrix.json");
  await writeFile(
    path,
    report([
      row("trusted native UI and live WebSocket model response", "failed"),
      row(deployment, "blocked"),
      row("ordinary Agent cleanup", "failed"),
      row("trusted native UI and live WebSocket model response", "failed"),
      row("authenticated console login", "passed"),
      row(deployment + marker, "failed"),
    ]),
  );
  await check("failed Agent cleanup, native UI, other / blocked rows present");
  await writeFile(path, report([row(deployment, "failed")]));
  await check("failed deployment");
  await writeFile(path, report([]));
  await check("no failed rows");
  await writeFile(path, marker);
  await check("unavailable");

  await t.test("identify only a corroborated terminal Codex probe exit", async () => {
    const { deployQaAgentAndWait } = await import("../helpers/qa-agent-deployment.ts");
    const { createQaReport } = await import("../helpers/qa-report.mjs");
    const cell = "compose/Codex";
    const scenario = "http-chat";
    const { selectQaMatrix } = await import("../helpers/qa-selection.mjs");
    const { scope, cells } = selectQaMatrix({});
    const metadata = { scope, selection: cells };
    const held = {
      component: "agent",
      check: "model-probe",
      code: "MODEL_PROBE_FAILED",
      checkedAt: "2026-01-01T00:00:00.000Z",
      cause: { kind: "PROCESS_EXIT", detail: "exit-7-attempt2" },
    };
    const error = {
      code: "RUNTIME_MODEL_PROBE_FAILED",
      message: marker,
      data: { runtimeFailure: held },
    };
    const fields = {
      code: held.code,
      attempt: 2,
      elapsedMs: 1,
      exitCode: 7,
      causeKind: "PROCESS_EXIT",
      causeDetail: "exit-7",
      failureClass: "http_5xx",
    };
    const event = {
      type: "line",
      kind: "wrapper",
      contentClass: "operational",
      level: "error",
      message: "codex.model_probe",
      stream: { source: "agent", restartCount: 0 },
      fields,
    };
    // Run the failing stage callback inline so we can check its saved outcome.
    const parent = { test: (_name: string, _options: unknown, run: () => Promise<void>) => run() };
    async function capture(work: () => Promise<unknown>) {
      const { stage } = createQaReport(path, metadata);
      await assert.rejects(
        stage(parent, cell, deployment, work, scenario),
        /Agent deployment failed:/,
      );
      const saved = JSON.parse(await readFile(path, "utf8")) as {
        outcomes: { reason: string; outcome: string; codexModelProbeExitedNonzero?: boolean }[];
      };
      const [failure] = saved.outcomes;
      assert.ok(failure);
      assert.equal(failure.outcome, "failed");
      return failure;
    }
    async function deploy(records: unknown[], preset = "Codex", page = {}) {
      const agent = { id: "a", namespaceId: "ns", preset };
      const root = "/namespaces/ns/agents/a/deployments/rev";
      const fixture = {
        async api(method: string, url: string) {
          if (method === "POST") {
            return { id: "rev" };
          }
          if (url === root) {
            return { status: "failed", error };
          }
          assert.equal(url, root + "/runtime/logs?source=agent&minLevel=error");
          return {
            revisionId: "rev",
            source: "agent",
            stream: event.stream,
            truncated: false,
            records,
            ...page,
          };
        },
        async record() {
          assert.fail("unexpected success");
        },
      };
      return capture(() => deployQaAgentAndWait(fixture, agent));
    }
    const first = { ...event, fields: { ...fields, attempt: 1 } };
    const confirmed = await deploy([first, event]);
    const valid = await readFile(path, "utf8");
    await check("failed deployment (Codex model probe exited nonzero)");
    // Same exit from an earlier attempt, same attempt with a different exit,
    // a non-wrapper suffix, malformed or absent evidence cannot confirm the exit.
    for (const records of [
      [first],
      [event, event],
      [event, first, event],
      [{ ...event, fields: { ...fields, attempt: true } }, event],
      [{ ...event, fields: { ...fields, exitCode: 8, causeDetail: "exit-8" } }],
      [event, { ...event, kind: "openclaw" }],
      [{ ...event, message: "other.model_probe" }],
      [{ ...event, fields: { ...fields, signal: "SIGINT" } }],
      [{ ...event, fields: { ...fields, failureClass: marker } }],
      [],
    ]) {
      assert.equal((await deploy(records)).codexModelProbeExitedNonzero, undefined);
    }
    assert.equal((await deploy([event], "OpenClaw")).codexModelProbeExitedNonzero, undefined);
    for (const page of [
      { truncated: true },
      { revisionId: "other" },
      { stream: { source: "agent", restartCount: 1 } },
    ]) {
      assert.equal((await deploy([event], "Codex", page)).codexModelProbeExitedNonzero, undefined);
    }
    // Byte-identical text thrown outside the deployment path carries no evidence.
    const imitation = await capture(async () => {
      throw new Error(confirmed.reason);
    });
    assert.equal(imitation.codexModelProbeExitedNonzero, undefined);
    await check("failed deployment");
    await writeFile(
      path,
      JSON.stringify({
        ...metadata,
        outcomes: [confirmed, row("ordinary Agent cleanup", "failed"), row(deployment, "blocked")],
      }),
    );
    await check(
      "failed Agent cleanup, deployment (Codex model probe exited nonzero) / blocked rows present",
    );
    await writeFile(path, JSON.stringify({ ...metadata, outcomes: [confirmed, confirmed] }));
    await check("failed deployment");
    await writeFile(
      path,
      JSON.stringify({ ...metadata, outcomes: [{ ...confirmed, scenario: "not-selected" }] }),
    );
    await check("failed deployment");
    const mixed = [confirmed, { ...imitation, scenario: "agent-audit" }];
    await writeFile(path, JSON.stringify({ ...metadata, outcomes: mixed }));
    await check("failed deployment");
    await writeFile(
      path,
      valid.replace(
        '"codexModelProbeExitedNonzero": true',
        '"codexModelProbeExitedNonzero": false, "codexModelProbeExitedNonzero": true',
      ),
    );
    await check("failed deployment");
    await writeFile(path, valid + " ".repeat(1024 * 1024));
    await check("unavailable");
  });

  // A redirected evidence directory cannot supply even a plausible stage.
  await writeFile(path, report([row(deployment, "failed")]));
  const moved = join(directory, "moved");
  await rename(evidence, moved);
  await symlink(moved, evidence, "dir");
  await check("unavailable");
});

test("native cron positive control requires its own successful completed run", async (t) => {
  const { assertNativeCronRunSucceeded } = await import("../helpers/native-cron-evidence.ts");
  const accepted = { ok: true, enqueued: true, runId: "control-run" };
  const finished = {
    jobId: "control-job",
    runId: "control-run",
    action: "finished",
    status: "ok",
  };
  type CronAcknowledgement = {
    ok: boolean;
    enqueued?: boolean;
    runId?: string;
    ran?: boolean;
    reason?: string;
  };
  type CronEntry = { jobId: string; runId: string; action: string; status: string };
  type CronRequest = Parameters<typeof assertNativeCronRunSucceeded>[0]["request"];
  type CronCall = { method: Parameters<CronRequest>[0]; params: Parameters<CronRequest>[1] };
  async function exercise(ack: CronAcknowledgement, entry: CronEntry | undefined) {
    const calls: CronCall[] = [];
    const proof = await assertNativeCronRunSucceeded({
      jobId: "control-job",
      async request(method, params) {
        calls.push({ method, params });
        if (method === "cron.run") {
          return ack;
        }
        assert.equal(method, "cron.runs");
        return { entries: entry === undefined ? [] : [entry] };
      },
      // One observation represents completion or exhausted polling, without a real timer.
      waitFor: async (_description, inspect) => inspect(),
    });
    return { proof, calls };
  }

  await t.test("records the accepted run only after its successful terminal result", async () => {
    const { proof, calls } = await exercise(accepted, finished);
    assert.deepEqual(proof, { jobId: "control-job", runId: "control-run", status: "ok" });
    assert.deepEqual(calls, [
      {
        method: "cron.run",
        params: { id: "control-job", mode: "force", waitTimeoutMs: 5_000 },
      },
      { method: "cron.runs", params: { id: "control-job", runId: "control-run", limit: 1 } },
    ]);
  });
  const rejectedRuns: [
    name: string,
    acknowledgement: CronAcknowledgement,
    entry: CronEntry,
    expected: RegExp,
  ][] = [
    [
      "a successful RPC that did not run the job",
      { ok: true, ran: false, reason: "invalid-spec" },
      finished,
      /must enqueue a run/,
    ],
    ["a different completed run", accepted, { ...finished, runId: "other-run" }, /enqueued run/],
    ["an unfinished run", accepted, { ...finished, action: "started" }, /must finish/],
    ["a failed terminal run", accepted, { ...finished, status: "error" }, /must succeed/],
  ];
  for (const [name, ack, entry, expected] of rejectedRuns) {
    await t.test(`rejects ${name}`, async () => {
      await assert.rejects(exercise(ack, entry), expected);
    });
  }
});

test("Agent audit links a deployment across pages without reading past the evidence", async () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const auditPath = `/namespaces/ns_${uuid(1)}/agents/agt_${uuid(2)}/audit-events?limit=2`;
  const readRequestId = `req_${uuid(3)}`;
  const deployRequestId = `req_${uuid(4)}`;
  const workId = `work_${"a".repeat(64)}`;
  const attemptId = `aud_${uuid(2)}`;
  const page = (events: AgentAuditPage["events"], nextCursor: string | null): AgentAuditPage => ({
    projectionVersion: AGENT_AUDIT_PROJECTION_VERSION,
    window: { start: "2025-12-31T00:00:01.000Z", end: "2026-01-01T00:00:01.000Z" },
    events,
    nextCursor,
  });
  const event = (n: number): Pick<AgentAuditEntry, "id" | "occurredAt" | "outcome"> => ({
    id: `aud_${uuid(n)}`,
    occurredAt: `2026-01-01T00:00:00.00000${n}Z`,
    outcome: "success",
  });
  const unlinked: AgentAuditEntry = { ...event(4), event: "api_request", operationId: "getAgent" };
  const read = { ...unlinked, requestId: readRequestId };
  const claim: AgentAuditEntry = {
    ...event(2),
    event: "work_claimed",
    workId,
    attemptId,
    workState: "claimed",
  };
  const queue: AgentAuditEntry = {
    ...event(1),
    event: "work_queued",
    workId,
    requestId: deployRequestId,
    workState: "queued",
  };
  const second = `${auditPath}&cursor=older`;
  const calls: string[] = [];
  const audit = (readEntry: AgentAuditEntry, resultAttempt = attemptId) => {
    const result: AgentAuditEntry = {
      ...event(3),
      event: "work_result",
      workId,
      attemptId: resultAttempt,
      workState: "succeeded",
    };
    return {
      auditPath,
      readRequestId,
      deployRequestId,
      async readPage(path: string) {
        calls.push(path);
        if (path === auditPath) {
          return page([readEntry, result], "older");
        }
        if (path === second) {
          return page([claim, queue], "oldest");
        }
        assert.equal(path, `${auditPath}&cursor=oldest`);
        return page([{ ...read, ...event(0), requestId: `req_${uuid(6)}` }], null);
      },
    };
  };

  // A JavaScript caller and an audit event can both lack a request ID.
  await assert.rejects(
    assertLinkedAgentAudit({ ...audit(unlinked), readRequestId: undefined }),
    /the Agent read must return its request ID/,
  );
  await assert.rejects(
    assertLinkedAgentAudit({ ...audit(read), deployRequestId: "" }),
    /the deployment must return its request ID/,
  );
  assert.deepEqual(calls, []);

  await assertLinkedAgentAudit(audit(read));
  assert.deepEqual(calls, [auditPath, second]);

  // The read can arrive after the first audit window has been exhausted.
  calls.length = 0;
  const pending = audit(unlinked);
  const delivered = audit(read);
  let windows = 0;
  await assertLinkedAgentAudit({
    ...delivered,
    async readPage(path) {
      if (path === auditPath) {
        windows++;
      }
      return (windows === 1 ? pending : delivered).readPage(path);
    },
  });
  assert.deepEqual(calls, [auditPath, second, `${auditPath}&cursor=oldest`, auditPath, second]);

  await assert.rejects(
    assertLinkedAgentAudit(audit({ ...read, outcome: "denied" })),
    /the successful Agent read must have an audit record/,
  );
  await assert.rejects(
    assertLinkedAgentAudit(audit(read, `aud_${uuid(5)}`)),
    /the result must refer to the claim for this deployment/,
  );
});
