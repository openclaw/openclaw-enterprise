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
import { codexLaunchEntrypoint } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { runtimeLogPageAtLevel } from "../../packages/occ/src/runtime-logs/read.ts";
import { sanitizeRuntimeLogChunk } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import { createCodexStartup, login, probe } from "../fixtures/codex-native-startup.mjs";
import { assertLinkedAgentAudit } from "../helpers/qa-agent-audit.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { readWorkflow, workflowCondition } from "./full-integration-workflow-fixture.ts";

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
  const workflow = await readWorkflow("full-integration-execution");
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
    async function deploy(records: readonly unknown[], preset = "Codex", page = {}) {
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
    // The first attempt saw nothing. The second answered but still exited nonzero.
    const runtime = createCodexStartup(t, {
      loginMode: "codex_pat",
      native: [
        login(),
        probe([], { status: 7, stderr: "HTTP 503" }),
        probe(
          [
            { type: "turn.started" },
            { type: "item.completed", item: { type: "agent_message", text: marker } },
            { type: "turn.completed" },
          ],
          { status: 7, stderr: marker },
        ),
      ],
    });
    runtime.start(codexLaunchEntrypoint());
    assert.equal(runtime.retryTimers.length, 1);
    runtime.retryAfter(1000);
    runtime.assertNativeScriptConsumed();
    assert.equal(runtime.appServerStarts, 0);
    assert.partialDeepStrictEqual(runtime.status(), { runtimeFailure: { cause: held.cause } });
    const stream = { source: "agent", restartCount: 0 } as const;
    const sanitized = sanitizeRuntimeLogChunk({
      stream,
      truncated: false,
      lines: runtime.diagnostics.map((raw) => ({ time: null, raw })),
    });
    const { records: errors } = runtimeLogPageAtLevel(
      {
        ...sanitized,
        revisionId: "rev",
        source: "agent",
        stream,
        observedAt: held.checkedAt,
        truncated: false,
        cursor: null,
      },
      "error",
    );
    const phase = errors.find((row) => row.type === "line" && row.fields?.phase === "model-probe");
    assert.ok(phase?.type === "line");
    assert.equal(phase.fields?.probeAttempt, 2);
    assert.equal(phase.fields?.probeEvents, "answered");
    assert.ok(!JSON.stringify(sanitized).includes("private report text"));
    const confirmed = await deploy(errors);
    const valid = await readFile(path, "utf8");
    assert.doesNotMatch(valid, /probeEvents|probeAttempt|answered/);
    await check("failed deployment (Codex model probe exited nonzero)");
    assert.equal((await deploy([first, event])).codexModelProbeExitedNonzero, true);
    // Same exit from an earlier attempt, same attempt with a different exit,
    // a non-wrapper suffix, malformed or absent evidence cannot confirm the exit.
    for (const records of [
      [phase],
      [{ ...event, fields: { ...fields, probeEvents: "answered" } }, phase],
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
  await assert.rejects(
    assertLinkedAgentAudit(audit({ ...read, outcome: "denied" })),
    /the successful Agent read must have an audit record/,
  );
  await assert.rejects(
    assertLinkedAgentAudit(audit(read, `aud_${uuid(5)}`)),
    /the result must refer to the claim for this deployment/,
  );
});
