// Offline analysis only. The workflow verifies cases; this checks the complete
// set of successful jobs and their timing evidence against the checked-out plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { advisoryJobTitle, checkAdvisoryRequest, planAdvisory } from "./qa-advisory.mjs";
import { advisoryJobs } from "./qa-matrix-jobs.mjs";

const [mode, ...directories] = process.argv.slice(2);
const limitMs = 1_200_000;
const repository = "openclaw/openclaw-enterprise";
const shaPattern = /^[a-f0-9]{40}$/;

function expectedJobs(invocations, nested) {
  const jobs = new Map([["Select advisory QA", null]]);
  const { jobs: groups, consumers } = advisoryJobs(invocations);
  if (consumers.size) {
    jobs.set("runtime-artifact / Build ordinary CI runtime", null);
  }
  const labels = {
    podman: "Podman",
    qa: "matrix",
    "local-installation": "installation",
    "openshell-shared": "shared OpenShell",
    openshell: "OpenShell",
    "oidc-agent-chat": "gateway routing",
  };
  for (const [job, rows] of Object.entries(groups)) {
    for (const [jobIndex, row] of rows.entries()) {
      const name = `QA ${labels[job]} (${advisoryJobTitle(row)})`;
      assert(!jobs.has(name), "Duplicate planned job");
      jobs.set(name, { job, jobIndex, lane: row.lane });
    }
  }
  // The original workflow ran these jobs directly. The dispatcher calls
  // CI once and Actions prefixes each job, including the nested image build.
  return nested ? new Map(Array.from(jobs, ([name, row]) => ["Quality / " + name, row])) : jobs;
}

function timestamp(value) {
  const ms = Date.parse(value);
  assert(
    Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/(:\d\d)Z$/, "$1.000Z"),
    "Invalid API timestamp",
  );
  return ms;
}

function matches(receipt, identity) {
  for (const [key, expected] of Object.entries(identity)) {
    assert(receipt[key] === expected, `Evidence mismatch for ${key}`);
  }
}

function timing(read, identity, activeMs) {
  const { job, jobIndex, attempt } = identity;
  const receipt = read(`qa-timing-${job}-${jobIndex}-attempt-${attempt}/qa-phase-timing.json`);
  matches(receipt, {
    ...identity,
    complete: true,
    selection: "advisory",
    result: "success",
    verification: "success",
    actionOutcome: "success",
  });
  const phases = {};
  let sum = 0;
  for (const key of ["setup", "run", "cleanup", "retention"]) {
    const { elapsedMs, outcome } = receipt.phases[key];
    assert(outcome === (key === "retention" ? "measured" : "success"), `Incomplete ${key}`);
    assert(Number.isSafeInteger(elapsedMs) && elapsedMs >= 0, `Invalid ${key} duration`);
    phases[key + "Ms"] = elapsedMs;
    sum += elapsedMs;
  }
  // Four phases truncate to milliseconds. API job boundaries truncate to seconds.
  const { residualMs, elapsedMs } = receipt;
  assert(Number.isInteger(residualMs) && residualMs >= 0 && residualMs < 4);
  assert(elapsedMs === sum + residualMs && elapsedMs < activeMs + 1000, "Inconsistent timing");
  return phases;
}

function measure(directory) {
  const read = (name) => JSON.parse(readFileSync(join(directory, name), "utf8"));
  const run = read("run.json");
  const { event, id, run_attempt: attempt, head_sha: head } = run;
  const nested = run.name === "QA Matrix Requests";
  assert(
    run.path === ".github/workflows/qa-advisory.yml" &&
      (nested || run.name === "QA Matrix Advisory" || run.name === undefined) &&
      run.repository.full_name === repository &&
      run.head_repository.full_name === repository,
    "Wrong Advisory source",
  );
  assert([id, attempt].every((n) => Number.isSafeInteger(n) && n > 0) && shaPattern.test(head));
  assert(run.status === "completed" && run.conclusion === "success", "Run did not pass");
  assert(!nested || event !== "push", "The Quality dispatcher does not run on push");
  checkAdvisoryRequest(run, event);
  const pr = event === "pull_request";
  assert(
    pr
      ? mode === "observe"
      : run.head_branch === "main" && ["push", "workflow_dispatch", "schedule"].includes(event),
    "Invalid event for trial",
  );
  assert(mode !== "burst" || event === "push", "Burst requires main pushes");
  const sha = pr ? readFileSync(join(directory, "merge-sha.txt"), "utf8").trim() : head;
  assert(shaPattern.test(sha) && (!pr || sha !== head), "Expected tested source SHA");
  const identity = { runId: String(id), attempt: String(attempt), sha };
  if (mode === "cold") {
    const cold = read("cold.json");
    matches(cold, { ...identity, cold: true });
    assert(
      typeof cold.evidence === "string" && cold.evidence.trim(),
      "Missing independent cold-cache evidence",
    );
  }
  // Never use push's reduced plan. A manual path filter can also narrow a
  // job without changing its name, so check the selection job's summary.
  const plan = planAdvisory({
    paths: "all",
    eventName: event === "schedule" ? event : "workflow_dispatch",
  });
  if (event === "workflow_dispatch") {
    const selection = read("selection.json");
    matches(selection, { run: identity.runId, attempt: identity.attempt, sha });
    assert(
      !selection.testFile && JSON.stringify(selection.paths) === JSON.stringify(plan.paths),
      "Partial dispatch",
    );
  }
  const expected = expectedJobs(plan.invocations, nested);
  const created = timestamp(run.created_at);
  const visible = timestamp(run.updated_at);
  const { jobs, total_count: total } = read("jobs.json");
  assert(Array.isArray(jobs) && jobs.length === total, "Incomplete full job list");
  const ids = new Set();
  const active = jobs.filter((job) => {
    assert(
      typeof job.name === "string" &&
        job.name &&
        Number.isSafeInteger(job.id) &&
        job.id > 0 &&
        !ids.has(job.id),
      "Unexpected or duplicate job",
    );
    ids.add(job.id);
    matches(job, { run_id: id, run_attempt: attempt, head_sha: head, status: "completed" });
    // The shared workflows also report skipped dispatch and ordinary CI jobs.
    // A skipped planned job must still fail the budget check.
    return (
      !nested ||
      job.conclusion !== "skipped" ||
      expected.has(job.name) ||
      job.name.startsWith("Quality / QA ")
    );
  });
  assert(active.length === expected.size, "Incomplete full job list");
  const lanes = active.map((job) => {
    const { name, labels } = job;
    const row = expected.get(name);
    assert(expected.delete(name), "Unexpected or duplicate job");
    matches(job, { conclusion: "success" });
    const queued = timestamp(job.created_at);
    const start = timestamp(job.started_at);
    const end = timestamp(job.completed_at);
    assert(
      created <= queued && queued <= start && start <= end && end <= visible,
      "Invalid job interval",
    );
    assert(
      Array.isArray(labels) &&
        labels.length &&
        labels.every((v) => typeof v === "string" && /^[\w.-]+$/.test(v)),
      "Invalid runner pool",
    );
    const activeMs = end - start;
    const phases = row ? timing(read, { ...identity, ...row }, activeMs) : {};
    return {
      name,
      pool: labels.sort().join(","),
      start,
      end,
      activeMs,
      pickupMs: start - queued,
      ...phases,
    };
  });
  const elapsedMs = visible - created;
  return {
    event,
    head,
    ...identity,
    created,
    visible,
    elapsedMs,
    withinBudget: elapsedMs < limitMs,
    runnerMinutes: lanes.reduce((sum, lane) => sum + lane.activeMs, 0) / 60_000,
    maxPickupMs: Math.max(...lanes.map((lane) => lane.pickupMs)),
    longestLane: lanes
      .filter((lane) => "cleanupMs" in lane)
      .sort((a, b) => b.activeMs - a.activeMs)[0].name,
    cleanupMs: lanes.reduce((sum, lane) => sum + (lane.cleanupMs ?? 0), 0),
    peakSlots: peaks(lanes),
    lanes,
  };
}

function peaks(jobs) {
  const peaks = Object.create(null);
  for (const [pool, rows] of Map.groupBy(jobs, (job) => job.pool)) {
    // Jobs ending at the same instant release their slots before new starts.
    const changes = rows.flatMap(({ start, end }) => [
      [start, 1],
      [end, -1],
    ]);
    let active = 0;
    peaks[pool] = 0;
    for (const [, change] of changes.sort(([a, x], [b, y]) => a - b || x - y)) {
      active += change;
      peaks[pool] = Math.max(peaks[pool], active);
    }
  }
  return peaks;
}

assert(
  ["observe", "cold", "burst"].includes(mode) && directories.length === (mode === "burst" ? 7 : 1),
  "Usage: qa-advisory-budget.mjs <observe|cold|burst> <run-directory>...",
);
const runs = directories.map(measure);
const starts = runs.map((run) => run.created);
const windowMs = Math.max(...starts) - Math.min(...starts);
assert(
  new Set(runs.map((run) => run.runId)).size === runs.length &&
    new Set(runs.map((run) => run.sha)).size === runs.length,
  "Duplicate run or SHA",
);
const qualified =
  mode !== "observe" && windowMs <= limitMs && runs.every((run) => run.withinBudget);
const peakSlots = peaks(runs.flatMap((run) => run.lanes));
const runnerMinutes = runs.reduce((sum, run) => sum + run.runnerMinutes, 0);
console.log(JSON.stringify({ mode, qualified, windowMs, peakSlots, runnerMinutes, runs }, null, 2));
if (mode !== "observe" && !qualified) {
  process.exitCode = 1;
}
