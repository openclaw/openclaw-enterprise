import { cooldownUntil, decideAdmission, type PreviousFull } from "./full-integration-admission.ts";

const repositoryId = 1350208775;
const requestsWorkflow = 380151323;
const retiredWorkflow = 351990468;
const main = "refs/heads/main";
const shaPattern = /^[a-f0-9]{40}$/;
const pageSize = 100;
const maximumHistoryRuns = 1000;
type UnmarkedEvent = "push" | "workflow_dispatch";
const maximumRecentJobReads = 64;
const legacyClockWindow = 60 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;
// GitHub includes waits for runners and approvals in its 35-day run limit.
const maximumRunTime = 35 * day;
const admissionName = "full-integration-admitted-v1";
const preflight = "Dispatch Preflight";
const admittedStep = "Confirm full admission marker";
const executionPrefix = "Execute / ";
const nonSuiteJobs = new Set([
  preflight,
  "Full Integration Aggregate",
  "Approve manual integration",
  "Reject invalid manual request",
  "Reject missing or inconsistent selection",
  // Earlier runs can still affect cooldown. Their CI lookup did not run the suite.
  "Reuse successful same-SHA CI",
]);

type Json = Record<string, unknown>;
type ReadGithub = (path: string) => Promise<unknown>;

type Marker = {
  id: number;
  runId: number;
  sha: string;
  createdAt: number;
};

type MarkerList = { complete: boolean; markers: Marker[] };

const newestMarkerFirst = (a: Marker, b: Marker) => b.createdAt - a.createdAt || b.id - a.id;

type History = {
  previousFull: PreviousFull;
  mainSha: string;
};

type HistoryOperation =
  | "main-ref"
  | "event-context"
  | "admission-markers"
  | "schedule-history"
  | "push-history"
  | "manual-history";

type FailureKind = "request-failed" | "invalid-metadata" | "incomplete-artifact-list";

class HistoryError extends Error {
  readonly kind: FailureKind;

  constructor(kind: FailureKind, options?: ErrorOptions) {
    super(kind, options);
    this.kind = kind;
  }
}

type UnknownHistory = {
  previousFull: { status: "unknown" };
  mainSha: null;
  failure?: { operation: HistoryOperation; kind: FailureKind };
};

function requireValid(value: unknown): asserts value {
  if (!value) {
    throw new HistoryError("invalid-metadata");
  }
}

function record(value: unknown): Json {
  requireValid(typeof value === "object" && value !== null && !Array.isArray(value));
  return value as Json;
}

function id(value: unknown): number {
  requireValid(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
  return value;
}

function sha(value: unknown): string {
  requireValid(typeof value === "string" && shaPattern.test(value));
  return value;
}

function timestamp(value: unknown): number {
  requireValid(typeof value === "string");
  const result = Date.parse(value);
  requireValid(Number.isSafeInteger(result));
  return result;
}

function rows(response: unknown, key: string): Json[] {
  const page = record(response);
  const values = page[key];
  requireValid(Array.isArray(values) && page.total_count === values.length);
  requireValid(values.length <= pageSize);
  return values.map(record);
}

function markerPage(response: unknown) {
  const page = record(response);
  const items = page.artifacts;
  const count = page.total_count;
  requireValid(
    Array.isArray(items) &&
      items.length <= pageSize &&
      typeof count === "number" &&
      Number.isSafeInteger(count) &&
      count >= items.length,
  );
  const results = [];
  const artifactIds = new Set<number>();
  for (const value of items) {
    const item = record(value);
    requireValid(item.name === admissionName && typeof item.expired === "boolean");
    const artifactId = id(item.id);
    // Even rows outside the schedule scope must represent distinct artifacts.
    requireValid(!artifactIds.has(artifactId));
    artifactIds.add(artifactId);
    if (item.expired) {
      continue;
    }
    const run = record(item.workflow_run);
    const runRepositoryId = id(run.repository_id);
    const headRepositoryId = id(run.head_repository_id);
    const headBranch = run.head_branch;
    requireValid(
      typeof headBranch === "string" && headBranch.length > 0 && !/[ \t\r\n\v\f]/u.test(headBranch),
    );
    if (
      runRepositoryId !== repositoryId ||
      headRepositoryId !== repositoryId ||
      headBranch !== "main"
    ) {
      continue;
    }
    results.push({
      id: artifactId,
      runId: id(run.id),
      sha: sha(run.head_sha),
      createdAt: timestamp(item.created_at),
    });
  }
  requireValid(new Set(results.map((item) => item.runId)).size === results.length);
  return { total: count, complete: count === items.length, markers: results, artifactIds };
}

async function readAdmissionMarkers(read: ReadGithub, currentRunId: number): Promise<MarkerList> {
  const query = new URLSearchParams({ name: admissionName, per_page: String(pageSize) });
  const path = `/actions/artifacts?${query}`;
  const first = markerPage(await read(path));
  if (first.complete) {
    return { complete: true, markers: first.markers.sort(newestMarkerFirst) };
  }
  if (first.total > pageSize) {
    throw new HistoryError("incomplete-artifact-list");
  }
  // Retry once. Only a stable short page can lead to an independent history check.
  const second = markerPage(await read(path));
  const byRun = new Map(second.markers.map((marker) => [marker.runId, marker]));
  const retained = first.markers.every((marker) => {
    const current = byRun.get(marker.runId);
    return (
      current?.id === marker.id &&
      current.sha === marker.sha &&
      current.createdAt === marker.createdAt
    );
  });
  if (second.complete && second.total >= first.total && retained) {
    return { complete: true, markers: second.markers.sort(newestMarkerFirst) };
  }
  if (
    !second.complete &&
    second.total === first.total &&
    second.markers.length === first.markers.length &&
    !byRun.has(currentRunId) &&
    retained
  ) {
    requireValid(
      first.artifactIds.size === second.artifactIds.size &&
        [...first.artifactIds].every((artifact) => second.artifactIds.has(artifact)),
    );
    return { complete: false, markers: second.markers.sort(newestMarkerFirst) };
  }
  throw new HistoryError("incomplete-artifact-list");
}

async function officialAttempt(read: ReadGithub, marker: Marker): Promise<Json | null> {
  const run = record(await read(`/actions/runs/${marker.runId}/attempts/1`));
  requireValid(run.id === marker.runId && run.run_attempt === 1);
  const workflow = id(run.workflow_id);
  if (workflow !== retiredWorkflow && workflow !== requestsWorkflow) {
    return null;
  }
  requireValid(
    run.head_sha === marker.sha &&
      run.head_branch === "main" &&
      record(run.repository).id === repositoryId &&
      record(run.head_repository).id === repositoryId &&
      (run.event === "schedule" ||
        run.event === "workflow_dispatch" ||
        (run.event === "push" && workflow === retiredWorkflow)),
  );
  return run;
}

async function attemptJobs(read: ReadGithub, marker: Marker): Promise<Json[]> {
  const jobs = rows(
    await read(`/actions/runs/${marker.runId}/attempts/1/jobs?per_page=${pageSize}`),
    "jobs",
  );
  requireValid(new Set(jobs.map((job) => id(job.id))).size === jobs.length);
  requireValid(
    jobs.every(
      (job) => job.run_id === marker.runId && job.run_attempt === 1 && job.head_sha === marker.sha,
    ),
  );
  return jobs;
}

function executionJobName(job: Json): string {
  const name = String(job.name);
  return name.startsWith(executionPrefix) ? name.slice(executionPrefix.length) : name;
}

function skippedFullPreparation(job: Json): boolean {
  if (job.status !== "completed" || job.conclusion !== "success" || !Array.isArray(job.steps)) {
    return false;
  }
  const steps = job.steps.map(record);
  return ["Inspect selected full-suite manifest", "Prepare full admission marker"].every((name) => {
    const matches = steps.filter((step) => step.name === name);
    return (
      matches.length === 1 &&
      matches[0]?.status === "completed" &&
      matches[0]?.conclusion === "skipped"
    );
  });
}

function requireAdmissionStep(jobs: Json[]) {
  const legacy = jobs.filter((job) => job.name === preflight);
  const execution = jobs.filter((job) => job.name === executionPrefix + preflight);
  requireValid(legacy.length <= 1 && execution.length <= 1);
  if (execution.length === 1 && legacy.length === 1) {
    // The outer dispatcher has a same-named preflight but never writes receipts.
    requireValid(
      Array.isArray(legacy[0]?.steps) &&
        !legacy[0].steps.map(record).some((step) => step.name === admittedStep),
    );
  }
  const matches = execution.length ? execution : legacy;
  const [job] = matches;
  requireValid(matches.length === 1 && job?.status === "completed" && Array.isArray(job.steps));
  const steps = job.steps.map(record).filter((step) => step.name === admittedStep);
  const [step] = steps;
  requireValid(steps.length === 1 && step?.status === "completed" && step.conclusion === "success");
  return { job, completedAt: timestamp(step.completed_at) };
}

const utcDate = (time: number) => new Date(time).toISOString().slice(0, 10);

// A long-running request can finish inside the cooldown even if it was
// created weeks ago. Keep the whole run lifetime plus the longest cooldown.
const historyStart = (now: number) => now - maximumRunTime - legacyClockWindow;

async function workflowRuns(
  read: ReadGithub,
  workflow: number,
  event: UnmarkedEvent | "schedule",
  oldest: string,
  latest?: string,
): Promise<Json[]> {
  const runs: Json[] = [];
  let endpoint = `/actions/workflows/${workflow}/runs`;
  let total = 0;
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      branch: "main",
      event,
      created: latest ? `${oldest}..${latest}` : `>=${oldest}`,
      per_page: String(pageSize),
      page: String(page),
    });
    let response: Json;
    try {
      response = record(await read(`${endpoint}?${query}`));
    } catch (error) {
      // The old workflow file is gone. Only a missing retired index permits
      // a repository lookup. Never mix pages from different indexes.
      const cause = error instanceof HistoryError ? error.cause : undefined;
      const missing = cause instanceof Error && "status" in cause && cause.status === 404;
      if (workflow !== retiredWorkflow || page !== 1 || !missing) {
        throw error;
      }
      // cdd1e754e removed the push trigger on 2026-11-10 UTC. Once all
      // possible clocks expire, a repository-wide push scan cannot help.
      if (event === "push" && oldest > "2026-11-10") {
        return [];
      }
      endpoint = "/actions/runs";
      response = record(await read(`${endpoint}?${query}`));
    }
    const count = response.total_count;
    const records = response.workflow_runs;
    requireValid(
      typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0 &&
        count < maximumHistoryRuns &&
        Array.isArray(records) &&
        (page === 1 || count === total) &&
        records.length === Math.min(pageSize, count - runs.length),
    );
    total = count;
    runs.push(...records.map(record));
    if (runs.length === total) {
      break;
    }
  }
  requireValid(new Set(runs.map((run) => id(run.id))).size === runs.length);
  if (endpoint === "/actions/runs") {
    return runs.filter((run) => id(run.workflow_id) === retiredWorkflow);
  }
  requireValid(runs.every((run) => run.workflow_id === workflow));
  return runs;
}

async function verifyQuietSchedules(
  read: ReadGithub,
  now: number,
  currentRunId: number,
  eventSha: string,
) {
  const scheduled = new Map<number, Json>();
  async function checkWindow(workflow: number, oldest: string, latest?: string) {
    const runs = await workflowRuns(read, workflow, "schedule", oldest, latest);
    for (const run of runs) {
      const runId = id(run.id);
      const created = timestamp(run.created_at);
      const date = utcDate(created);
      requireValid(
        !scheduled.has(runId) &&
          run.event === "schedule" &&
          run.head_branch === "main" &&
          record(run.repository).id === repositoryId &&
          record(run.head_repository).id === repositoryId &&
          date >= oldest &&
          (!latest || date <= latest) &&
          created <= now,
      );
      const attempt = id(run.run_attempt);
      const head = sha(run.head_sha);
      if (runId === currentRunId) {
        requireValid(
          workflow === requestsWorkflow &&
            attempt === 1 &&
            head === eventSha &&
            run.status === "in_progress" &&
            run.conclusion === null,
        );
      } else {
        // Even a lane that started at completion must be out of cooldown.
        // A missing marker cannot distinguish a recent Quality run from Full.
        const finished = timestamp(run.updated_at);
        requireValid(
          run.status === "completed" &&
            typeof run.conclusion === "string" &&
            created <= finished &&
            now >= cooldownUntil(finished, finished),
        );
      }
      scheduled.set(runId, run);
    }
  }
  const oldest = utcDate(historyStart(now));
  await checkWindow(requestsWorkflow, oldest);
  requireValid(scheduled.has(currentRunId));
  // The retired workflow ran every 15 minutes. Four UTC days fit below
  // GitHub's 1,000-result limit even before the cadence changed.
  for (let from = Date.parse(oldest); from <= now; from += 4 * day) {
    const next = from + 4 * day;
    await checkWindow(retiredWorkflow, utcDate(from), next <= now ? utcDate(next - 1) : undefined);
  }
  return scheduled;
}

function qualityDispatch(jobs: Json[]): boolean {
  // The shared workflow also serves Quality. Only its own selection job
  // can exclude a dispatch. A skipped job or missing receipt proves nothing.
  const selector = jobs.find(
    (job) =>
      (job.name === "Quality / Select advisory QA" || job.name === "Select advisory QA") &&
      job.conclusion !== "skipped" &&
      job.started_at != null,
  );
  if (!selector) {
    return false;
  }
  const prefix = selector.name === "Select advisory QA" ? "" : "Quality / ";
  timestamp(selector.started_at);
  requireValid(
    (selector.status === "completed" && typeof selector.conclusion === "string") ||
      (selector.status === "in_progress" && selector.conclusion === null),
  );
  // Reject a mixed job list even when a reusable caller prefixes both
  // Quality and Full jobs with the same name.
  requireValid(
    jobs.every(
      (job) =>
        job === selector ||
        (job.status === "completed" && job.conclusion === "skipped") ||
        job.name === prefix + "runtime-artifact / Build ordinary CI runtime" ||
        (typeof job.name === "string" && job.name.startsWith(prefix + "QA ")),
    ),
  );
  return true;
}

async function readUnmarkedClock(
  read: ReadGithub,
  event: UnmarkedEvent,
  now: number,
  markersComplete: boolean,
  markedManualRuns?: ReadonlySet<number>,
): Promise<PreviousFull> {
  const oldest = utcDate(historyStart(now));
  const runs = await workflowRuns(read, retiredWorkflow, event, oldest);
  if (event === "workflow_dispatch") {
    runs.push(...(await workflowRuns(read, requestsWorkflow, event, oldest)));
  }
  const recent = runs.filter((run) => {
    requireValid(
      run.head_branch === "main" &&
        run.event === event &&
        record(run.repository).id === repositoryId &&
        record(run.head_repository).id === repositoryId,
    );
    return run.status !== "completed" || timestamp(run.updated_at) > now - legacyClockWindow;
  });
  if (event === "push" && recent.some((run) => run.status === "in_progress")) {
    return { status: "active" };
  }
  requireValid(recent.length <= maximumRecentJobReads);
  let clock: PreviousFull = { status: "none" };
  for (const indexed of recent) {
    const attempt = id(indexed.run_attempt);
    const marker = {
      id: id(indexed.id),
      runId: id(indexed.id),
      sha: sha(indexed.head_sha),
      createdAt: 0,
    };
    const run = await officialAttempt(read, marker);
    requireValid(run && run.workflow_id === indexed.workflow_id && run.event === event);
    if (markedManualRuns?.has(marker.runId)) {
      requireValid(attempt === 1);
      continue;
    }
    const jobs = await attemptJobs(read, marker);
    const live = ["queued", "in_progress", "pending", "waiting", "requested"].includes(
      String(run.status),
    );
    requireValid(live || (run.status === "completed" && typeof run.conclusion === "string"));
    if (run.workflow_id === requestsWorkflow && qualityDispatch(jobs)) {
      continue;
    }
    // Only an original Full attempt provides a reliable clock. A partial
    // rerun can carry forward old jobs under new IDs.
    requireValid(attempt === 1);
    // A cancelled dispatch can confirm admission before any lane starts.
    // If its receipt is missing, the same step still establishes its clock.
    if (
      !markersComplete &&
      !live &&
      jobs.some((job) => {
        if (executionJobName(job) !== preflight || job.conclusion === "skipped") {
          return false;
        }
        requireValid(Array.isArray(job.steps));
        return job.steps
          .map(record)
          .some((step) => step.name === admittedStep && step.conclusion === "success");
      })
    ) {
      clock = combineClocks(clock, finishedAdmission(run, jobs));
      continue;
    }
    const occupied = jobs.filter(
      (job) =>
        !nonSuiteJobs.has(executionJobName(job)) &&
        job.conclusion !== "skipped" &&
        job.started_at != null,
    );
    let selectionUnknown = false;
    if (event === "workflow_dispatch") {
      const executions = jobs.filter((job) => job.name === executionPrefix + preflight);
      requireValid(executions.length <= 1);
      const [execution] = executions;
      // The execution workflow gates these suite jobs on full selection.
      const fullSuiteWork = occupied.some((job) => {
        const name = executionJobName(job);
        return name === "Runtime Image Fixture" || name.startsWith("Same-SHA ");
      });
      if (!fullSuiteWork) {
        // A targeted run can build the shared image. Require a successful
        // execution preflight that explicitly skipped both full-only steps.
        if (execution && run.conclusion !== "cancelled" && skippedFullPreparation(execution)) {
          continue;
        }
        selectionUnknown = true;
      }
      if (live) {
        // Started suite work or a started, viable preflight may still be full.
        if (
          occupied.length > 0 ||
          jobs.some(
            (job) =>
              executionJobName(job) === preflight &&
              job.started_at != null &&
              (job.status !== "completed" || job.conclusion === "success"),
          )
        ) {
          return { status: "active" };
        }
        // Approval can be visible before the selected jobs are recorded.
        requireValid(
          !jobs.some(
            (job) =>
              job.name === "Approve manual integration" &&
              job.status === "completed" &&
              job.conclusion === "success",
          ),
        );
        continue;
      }
    }
    if (live) {
      if (run.status === "in_progress" || occupied.length > 0) {
        return { status: "active" };
      }
      continue;
    }
    if (occupied.length === 0) {
      continue;
    }
    const startedAt = Math.min(...occupied.map((job) => timestamp(job.started_at)));
    const finishedAt = Math.max(
      timestamp(run.updated_at),
      ...occupied.map((job) => timestamp(job.completed_at)),
    );
    requireValid(startedAt <= finishedAt && finishedAt <= now);
    if (selectionUnknown) {
      // Shared work with uncertain selection can still affect cadence.
      // Ignore it once even the visible suite start and run finish allow admission.
      requireValid(
        decideAdmission({
          now,
          eventSha: marker.sha,
          mainSha: marker.sha,
          previousFull: { status: "finished", startedAt, finishedAt },
        }).result === "admit",
      );
      continue;
    }
    clock = combineClocks(clock, { status: "finished", startedAt, finishedAt });
  }
  return clock;
}

async function readSkipFromShortPages(
  read: ReadGithub,
  request: ReadGithub,
  marker: Marker | undefined,
  now: number,
): Promise<{ status: "active" } | { status: "cooldown-bound"; until: number } | undefined> {
  if (!marker) {
    return undefined;
  }
  const run = await officialAttempt(read, marker);
  const active = run?.status === "in_progress" && run.conclusion === null;
  const completed = (row: Json) =>
    row.status === "completed" && (row.conclusion === "success" || row.conclusion === "failure");
  // Even a start as late as completion cannot keep an old attempt in cooldown.
  if (
    run?.status === "completed" &&
    typeof run.conclusion === "string" &&
    timestamp(run.updated_at) <= now - legacyClockWindow
  ) {
    return undefined;
  }
  if (run?.event !== "schedule" || (!active && !completed(run))) {
    throw new HistoryError("incomplete-artifact-list");
  }
  const finishedAt = active ? now : timestamp(run.updated_at);
  if (finishedAt > now) {
    throw new HistoryError("incomplete-artifact-list");
  }
  const jobs = await attemptJobs(request, marker);
  const { job: admissionJob, completedAt: admittedAt } = requireAdmissionStep(jobs);
  const admissionStartedAt = timestamp(admissionJob.started_at);
  const admissionFinishedAt = timestamp(admissionJob.completed_at);
  requireValid(
    admissionJob.name === executionPrefix + preflight &&
      admissionJob.conclusion === "success" &&
      admissionStartedAt <= marker.createdAt &&
      marker.createdAt <= admittedAt &&
      admittedAt <= admissionFinishedAt &&
      admissionFinishedAt <= now,
  );
  // Require the actual lane step, not just an allocated runner or a cache warmer.
  const running = (row: Json) =>
    row.status === "in_progress" && row.conclusion === null && row.completed_at === null;
  const matchesState = active ? running : completed;
  const occupied = jobs.some((job) => {
    if (
      !matchesState(job) ||
      typeof job.name !== "string" ||
      !job.name.startsWith(executionPrefix) ||
      !executionJobName(job).trim() ||
      nonSuiteJobs.has(executionJobName(job)) ||
      !Array.isArray(job.steps)
    ) {
      return false;
    }
    const steps = job.steps
      .map(record)
      .filter((step) => step.name === "Run ./.github/actions/run-ci-lane");
    const [step] = steps;
    if (steps.length !== 1 || !step || !matchesState(step)) {
      return false;
    }
    const startedAt = timestamp(job.started_at);
    const laneStartedAt = timestamp(step.started_at);
    if (!(admissionFinishedAt <= startedAt && startedAt <= laneStartedAt && laneStartedAt <= now)) {
      return false;
    }
    if (active) {
      return true;
    }
    const laneFinishedAt = timestamp(step.completed_at);
    const jobFinishedAt = timestamp(job.completed_at);
    return (
      laneStartedAt < laneFinishedAt &&
      laneFinishedAt <= jobFinishedAt &&
      jobFinishedAt <= finishedAt
    );
  });
  // An incomplete list only proves a skip, and the attempt may have finished
  // while GitHub returned the jobs. This read must bypass the history cache.
  if (!occupied) {
    throw new HistoryError("incomplete-artifact-list");
  }
  const fresh = await officialAttempt(request, marker);
  if (
    fresh?.event !== "schedule" ||
    fresh.workflow_id !== run.workflow_id ||
    fresh.status !== run.status ||
    fresh.conclusion !== run.conclusion
  ) {
    throw new HistoryError("incomplete-artifact-list");
  }
  if (active) {
    return { status: "active" };
  }
  requireValid(
    fresh.updated_at === run.updated_at &&
      jobs.every((job) => {
        const start = timestamp(job.started_at);
        const end = timestamp(job.completed_at);
        // GitHub can stamp a skipped job's start after its completion.
        // Both timestamps must still fall within the completed run's upper bound.
        return (
          job.status === "completed" &&
          typeof job.conclusion === "string" &&
          end <= finishedAt &&
          start <= (job.conclusion === "skipped" ? finishedAt : end)
        );
      }),
  );
  // The full clock starts no earlier than admission. Using the verified lane's
  // own start could overstate the wait if another suite job started first.
  const until = cooldownUntil(admittedAt, finishedAt);
  if (now >= until) {
    throw new HistoryError("incomplete-artifact-list");
  }
  return { status: "cooldown-bound", until };
}

function finishedAdmission(run: Json, jobs: Json[]): PreviousFull {
  const { completedAt: admittedAt } = requireAdmissionStep(jobs);
  const suiteStartTimes = jobs
    .filter(
      (job) =>
        !nonSuiteJobs.has(executionJobName(job)) &&
        job.conclusion !== "skipped" &&
        job.started_at != null,
    )
    .map((job) => timestamp(job.started_at));
  const startedAt = suiteStartTimes.length
    ? Math.max(admittedAt, Math.min(...suiteStartTimes))
    : admittedAt;
  const finishedAt = Math.max(
    timestamp(run.updated_at),
    ...jobs.filter((job) => job.completed_at != null).map((job) => timestamp(job.completed_at)),
  );
  requireValid(startedAt <= finishedAt);
  return { status: "finished", startedAt, finishedAt };
}

async function readPrevious(
  read: ReadGithub,
  previous: Marker[],
  currentRunId: number,
  markedManualRuns: Set<number>,
  scheduled?: ReadonlyMap<number, Json>,
): Promise<PreviousFull> {
  let clock: PreviousFull = { status: "none" };
  for (const marker of previous) {
    requireValid(marker.runId !== currentRunId);
    const run = await officialAttempt(read, marker);
    if (!run) {
      continue;
    }
    if (scheduled && run.event === "schedule") {
      const indexed = scheduled.get(marker.runId);
      requireValid(indexed?.workflow_id === run.workflow_id && indexed?.head_sha === marker.sha);
    }
    if (["queued", "in_progress", "pending", "waiting", "requested"].includes(String(run.status))) {
      return { status: "active" };
    }
    requireValid(run.status === "completed" && typeof run.conclusion === "string");
    const jobs = await attemptJobs(read, marker);
    clock = combineClocks(clock, finishedAdmission(run, jobs));
    if (run.event === "workflow_dispatch") {
      markedManualRuns.add(marker.runId);
    }
  }
  return clock;
}

function combineClocks(marked: PreviousFull, legacy: PreviousFull): PreviousFull {
  if (marked.status === "active" || legacy.status === "active") {
    return { status: "active" };
  }
  if (marked.status !== "finished") {
    return legacy;
  }
  if (legacy.status !== "finished") {
    return marked;
  }
  return {
    status: "finished",
    startedAt: Math.max(marked.startedAt, legacy.startedAt),
    finishedAt: Math.max(marked.finishedAt, legacy.finishedAt),
  };
}

// The caller must serialize full admissions before using this projection. It
// consumes only GitHub's locator and attempt/job metadata, never marker bytes.
export async function readScheduleHistory(
  read: ReadGithub,
  eventSha: string,
  currentRunId: number,
  now: number,
): Promise<History | UnknownHistory> {
  let operation: HistoryOperation = "main-ref";
  async function request(path: string) {
    try {
      return await read(path);
    } catch (error) {
      throw new HistoryError("request-failed", { cause: error });
    }
  }
  async function readMain() {
    const ref = record(await request("/git/ref/heads/main"));
    requireValid(ref.ref === main && record(ref.object).type === "commit");
    return sha(record(ref.object).sha);
  }
  const attemptReads = new Map<string, Promise<unknown>>();
  const readHistory: ReadGithub = (path) => {
    if (!path.startsWith("/actions/runs/")) {
      return request(path);
    }
    const existing = attemptReads.get(path);
    if (existing) {
      return existing;
    }
    const pending = request(path);
    attemptReads.set(path, pending);
    return pending;
  };
  try {
    const firstMain = await readMain();
    operation = "event-context";
    requireValid(
      sha(eventSha) === eventSha && id(currentRunId) === currentRunId && Number.isSafeInteger(now),
    );
    if (firstMain !== eventSha) {
      return { previousFull: { status: "none" }, mainSha: firstMain };
    }
    operation = "admission-markers";
    const markedManualRuns = new Set<number>();
    const admission = await readAdmissionMarkers(readHistory, currentRunId);
    let scheduled: ReadonlyMap<number, Json> | undefined;
    if (!admission.complete) {
      const previousFull = await readSkipFromShortPages(
        readHistory,
        request,
        admission.markers[0],
        now,
      );
      if (previousFull) {
        operation = "main-ref";
        return { previousFull, mainSha: await readMain() };
      }
      operation = "schedule-history";
      scheduled = await verifyQuietSchedules(readHistory, now, currentRunId, eventSha);
    }
    const marked = await readPrevious(
      readHistory,
      admission.markers,
      currentRunId,
      markedManualRuns,
      scheduled,
    );
    // Receipt-only deployment was best effort. An older marker cannot hide a
    // more recent legacy push that executed with no admission marker.
    operation = "push-history";
    const legacy =
      marked.status === "active"
        ? ({ status: "none" } as const)
        : await readUnmarkedClock(readHistory, "push", now, admission.complete);
    const observed = combineClocks(marked, legacy);
    // Approved manual full runs keep their existing approval path. Their
    // best-effort marker can be absent even when the full-only jobs ran.
    operation = "manual-history";
    const manual =
      observed.status === "active"
        ? ({ status: "none" } as const)
        : await readUnmarkedClock(
            readHistory,
            "workflow_dispatch",
            now,
            admission.complete,
            markedManualRuns,
          );
    const previousFull = combineClocks(observed, manual);
    operation = "main-ref";
    return { previousFull, mainSha: await readMain() };
  } catch (error) {
    const unknown: UnknownHistory = {
      previousFull: { status: "unknown" },
      mainSha: null,
    };
    if (error instanceof HistoryError) {
      unknown.failure = { operation, kind: error.kind };
    }
    return unknown;
  }
}
