import { cooldownUntil, decideAdmission, type PreviousFull } from "./full-integration-admission.ts";

const repositoryId = 1350208775;
const workflowId = 351990468;
const main = "refs/heads/main";
const shaPattern = /^[a-f0-9]{40}$/;
const pageSize = 100;
const maximumHistoryRuns = 1000;
const maximumAttemptJobs = 100;
const completedJobPageSize = 15;
type UnmarkedEvent = "push" | "workflow_dispatch";
const maximumRecentJobReads = 64;
const legacyClockWindow = 60 * 60 * 1000;
const admissionName = "full-integration-admitted-v1";
const exercisedName = (sha: string) => `full-integration-exercised-v1-${sha}`;
const preflight = "Dispatch Preflight";
const aggregate = "Full Integration Aggregate";
const admittedStep = "Confirm full admission marker";
const exercisedStep = "Confirm full coverage marker";
const executionPrefix = "Execute / ";
// Targeted dispatches can build the shared image. CI reuse still requires run_all.
const reuseJob = "Reuse successful same-SHA CI";
const nonSuiteJobs = new Set([
  preflight,
  aggregate,
  "Approve manual integration",
  "Reject missing or inconsistent selection",
  reuseJob,
]);

type Json = Record<string, unknown>;
type ReadGithub = (path: string) => Promise<unknown>;

type Marker = {
  id: number;
  runId: number;
  sha: string;
  createdAt: number;
};

type MarkerList =
  { complete: true; markers: Marker[] } | { complete: false; candidate: Marker | undefined };
type ReadMarkers = (name: string) => Promise<MarkerList>;

const newestMarkerFirst = (a: Marker, b: Marker) => b.createdAt - a.createdAt || b.id - a.id;

type History = {
  previousFull: PreviousFull;
  mainSha: string;
  lastExercisedSha: string | null;
};

type HistoryOperation =
  | "main-ref"
  | "event-context"
  | "admission-markers"
  | "push-history"
  | "manual-history"
  | "coverage-markers";

type FailureKind = "request-failed" | "invalid-metadata" | "incomplete-artifact-list";

class HistoryError extends Error {
  readonly kind: FailureKind;

  constructor(kind: FailureKind) {
    super(kind);
    this.kind = kind;
  }
}

type UnknownHistory = {
  previousFull: { status: "unknown" };
  mainSha: null;
  lastExercisedSha: null;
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

function markerPage(response: unknown, name: string) {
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
    requireValid(item.name === name && typeof item.expired === "boolean");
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
  return { total: count, complete: count === items.length, markers: results };
}

function createMarkerReader(read: ReadGithub, currentRunId: number): ReadMarkers {
  let canRecheck = true;
  return async (name) => {
    const query = new URLSearchParams({ name, per_page: String(pageSize) });
    const path = `/actions/artifacts?${query}`;
    const first = markerPage(await read(path), name);
    let markers = first.markers;
    if (!first.complete) {
      if (!canRecheck || first.total > pageSize) {
        throw new HistoryError("incomplete-artifact-list");
      }
      canRecheck = false;
      const second = markerPage(await read(path), name);
      const byRun = new Map(second.markers.map((marker) => [marker.runId, marker]));
      const retained = first.markers.every((marker) => {
        const current = byRun.get(marker.runId);
        return (
          current?.id === marker.id &&
          current.sha === marker.sha &&
          current.createdAt === marker.createdAt
        );
      });
      // Only a complete replacement can feed admission and coverage history.
      if (second.complete && second.total >= first.total && retained) {
        markers = second.markers;
      } else if (
        name === admissionName &&
        !second.complete &&
        second.total === first.total &&
        second.markers.length === first.markers.length &&
        !byRun.has(currentRunId) &&
        retained
      ) {
        return {
          complete: false,
          candidate: second.markers.sort(newestMarkerFirst)[0],
        };
      } else {
        throw new HistoryError("incomplete-artifact-list");
      }
    }
    return { complete: true, markers: markers.sort(newestMarkerFirst) };
  };
}

async function officialAttempt(read: ReadGithub, marker: Marker): Promise<Json | null> {
  const run = record(await read(`/actions/runs/${marker.runId}/attempts/1`));
  requireValid(run.id === marker.runId && run.run_attempt === 1);
  if (id(run.workflow_id) !== workflowId) {
    return null;
  }
  requireValid(
    run.head_sha === marker.sha &&
      run.head_branch === "main" &&
      record(run.repository).id === repositoryId &&
      record(run.head_repository).id === repositoryId &&
      ["schedule", "push", "workflow_dispatch"].includes(String(run.event)),
  );
  return run;
}

function attemptJobs(read: ReadGithub, marker: Marker, run: Json): Promise<Json[]> {
  // Large job lists can time out. Page completed attempts only, so a live
  // attempt cannot combine job states from different reads.
  const completed = run.status === "completed";
  return readPages(read, `/actions/runs/${marker.runId}/attempts/1/jobs`, {
    key: "jobs",
    perPage: completed ? completedJobPageSize : maximumAttemptJobs,
    limit: maximumAttemptJobs,
    validate(job) {
      requireValid(
        job.run_id === marker.runId && job.run_attempt === 1 && job.head_sha === marker.sha,
      );
      if (completed) {
        // A stale page can hide a lane start that still counts toward cooldown.
        requireValid(
          job.status === "completed" &&
            typeof job.conclusion === "string" &&
            job.conclusion.trim().length > 0,
        );
        if (job.conclusion !== "skipped") {
          timestamp(job.started_at);
          timestamp(job.completed_at);
        }
      }
    },
  });
}

function executionJobName(job: Json): string {
  const name = String(job.name);
  return name.startsWith(executionPrefix) ? name.slice(executionPrefix.length) : name;
}

function skippedFullPreparation(job: Json): boolean {
  if (
    executionJobName(job) !== preflight ||
    job.status !== "completed" ||
    job.conclusion !== "success" ||
    !Array.isArray(job.steps)
  ) {
    return false;
  }
  const steps = job.steps.map(record);
  return ["Prepare fresh lane fallback", "Prepare full admission marker"].every((name) => {
    const matches = steps.filter((step) => step.name === name);
    return (
      matches.length === 1 &&
      matches[0]?.status === "completed" &&
      matches[0]?.conclusion === "skipped"
    );
  });
}

function requireMarkerStep(jobs: Json[], jobName: string, stepName: string) {
  const legacy = jobs.filter((job) => job.name === jobName);
  const execution = jobs.filter((job) => job.name === executionPrefix + jobName);
  requireValid(legacy.length <= 1 && execution.length <= 1);
  if (execution.length === 1 && legacy.length === 1) {
    // The outer dispatcher has a same-named preflight but never writes receipts.
    requireValid(
      jobName === preflight &&
        Array.isArray(legacy[0]?.steps) &&
        !legacy[0].steps.map(record).some((step) => step.name === stepName),
    );
  }
  const matches = execution.length ? execution : legacy;
  const [job] = matches;
  requireValid(matches.length === 1 && job?.status === "completed" && Array.isArray(job.steps));
  const steps = job.steps.map(record).filter((step) => step.name === stepName);
  const [step] = steps;
  requireValid(steps.length === 1 && step?.status === "completed" && step.conclusion === "success");
  return { job, completedAt: timestamp(step.completed_at) };
}

async function readPages(
  read: ReadGithub,
  path: string,
  options: {
    key: "jobs" | "workflow_runs";
    filters?: Record<string, string>;
    perPage: number;
    limit: number;
    validate?: (row: Json) => void;
  },
): Promise<Json[]> {
  const rows: Json[] = [];
  const ids = new Set<number>();
  let total: number | undefined;
  for (let page = 1; ; page += 1) {
    const query = new URLSearchParams({
      ...options.filters,
      per_page: String(options.perPage),
    });
    if (options.perPage < options.limit) {
      query.set("page", String(page));
    }
    const response = record(await read(`${path}?${query}`));
    const count = response.total_count;
    const values = response[options.key];
    requireValid(
      typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0 &&
        count <= options.limit &&
        (total === undefined || count === total) &&
        Array.isArray(values) &&
        values.length === Math.min(options.perPage, count - rows.length),
    );
    total = count;
    for (const value of values) {
      const row = record(value);
      const rowId = id(row.id);
      requireValid(!ids.has(rowId));
      ids.add(rowId);
      options.validate?.(row);
      rows.push(row);
    }
    if (rows.length === total) {
      return rows;
    }
  }
}

function workflowRuns(read: ReadGithub, event: UnmarkedEvent): Promise<Json[]> {
  return readPages(read, `/actions/workflows/${workflowId}/runs`, {
    key: "workflow_runs",
    filters: { branch: "main", event },
    perPage: pageSize,
    // The API can truncate filtered history at this count.
    limit: maximumHistoryRuns - 1,
  });
}

async function readUnmarkedClock(
  read: ReadGithub,
  event: UnmarkedEvent,
  now: number,
  markedManualRuns?: ReadonlySet<number>,
): Promise<PreviousFull> {
  const recent = (await workflowRuns(read, event)).filter((run) => {
    requireValid(
      run.workflow_id === workflowId &&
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
  let latestStart: number | undefined;
  let latestFinish: number | undefined;
  for (const indexed of recent) {
    // A legacy partial rerun can carry forward old job clocks under new job IDs.
    // Only bootstrap from exact original attempts with verified timing.
    requireValid(indexed.run_attempt === 1);
    const marker = {
      id: id(indexed.id),
      runId: id(indexed.id),
      sha: sha(indexed.head_sha),
      createdAt: 0,
    };
    const run = await officialAttempt(read, marker);
    requireValid(run && run.event === event);
    if (markedManualRuns?.has(marker.runId)) {
      continue;
    }
    const jobs = await attemptJobs(read, marker, run);
    const live = ["queued", "in_progress", "pending", "waiting", "requested"].includes(
      String(run.status),
    );
    requireValid(live || (run.status === "completed" && typeof run.conclusion === "string"));
    const occupied = jobs.filter(
      (job) =>
        !nonSuiteJobs.has(executionJobName(job)) &&
        job.conclusion !== "skipped" &&
        job.started_at != null,
    );
    let selectionUnknown = false;
    if (event === "workflow_dispatch") {
      const reuseJobs = jobs.filter((job) => executionJobName(job) === reuseJob);
      requireValid(reuseJobs.length <= 1);
      const [reuse] = reuseJobs;
      // The execution workflow gates these suite jobs on full selection.
      const fullSuiteWork = occupied.some((job) => {
        const name = executionJobName(job);
        return name === "Runtime Image Fixture" || name.startsWith("Same-SHA ");
      });
      if (!fullSuiteWork) {
        // Cancellation can skip reuse. Only explicit full-only preparation
        // skips on a successful preflight establish a targeted selection.
        const skippedReuse = reuse?.conclusion === "skipped";
        if (skippedReuse && run.conclusion !== "cancelled" && jobs.some(skippedFullPreparation)) {
          continue;
        }
        selectionUnknown = !reuse || skippedReuse;
      }
      if (live) {
        // Started suite work or a started, viable preflight may still be full.
        if (
          !selectionUnknown ||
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
          lastExercisedSha: null,
        }).result === "admit",
      );
      continue;
    }
    latestStart = Math.max(latestStart ?? startedAt, startedAt);
    latestFinish = Math.max(latestFinish ?? finishedAt, finishedAt);
  }
  return latestStart === undefined || latestFinish === undefined
    ? { status: "none" }
    : { status: "finished", startedAt: latestStart, finishedAt: latestFinish };
}

async function readSkipFromShortPages(
  request: ReadGithub,
  marker: Marker | undefined,
  now: number,
): Promise<{ status: "active" } | { status: "cooldown-bound"; until: number }> {
  if (!marker) {
    throw new HistoryError("incomplete-artifact-list");
  }
  const run = await officialAttempt(request, marker);
  const active = run?.status === "in_progress" && run.conclusion === null;
  const completed = (row: Json) =>
    row.status === "completed" && (row.conclusion === "success" || row.conclusion === "failure");
  if (run?.event !== "schedule" || (!active && !completed(run))) {
    throw new HistoryError("incomplete-artifact-list");
  }
  const finishedAt = active ? now : timestamp(run.updated_at);
  // Even a start as late as completion cannot keep an old attempt in cooldown.
  if (!active && (finishedAt > now || now >= cooldownUntil(finishedAt, finishedAt))) {
    throw new HistoryError("incomplete-artifact-list");
  }
  const jobs = await attemptJobs(request, marker, run);
  const { job: admissionJob, completedAt: admittedAt } = requireMarkerStep(
    jobs,
    preflight,
    admittedStep,
  );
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
      jobs.every(
        (job) =>
          job.status === "completed" &&
          typeof job.conclusion === "string" &&
          timestamp(job.started_at) <= timestamp(job.completed_at) &&
          timestamp(job.completed_at) <= finishedAt,
      ),
  );
  // The full clock starts no earlier than admission. Using the verified lane's
  // own start could overstate the wait if another suite job started first.
  const until = cooldownUntil(admittedAt, finishedAt);
  if (now >= until) {
    throw new HistoryError("incomplete-artifact-list");
  }
  return { status: "cooldown-bound", until };
}

async function readPrevious(
  read: ReadGithub,
  previous: Marker[],
  currentRunId: number,
  markedManualRuns: Set<number>,
): Promise<PreviousFull> {
  let clock: PreviousFull = { status: "none" };
  for (const marker of previous) {
    requireValid(marker.runId !== currentRunId);
    const run = await officialAttempt(read, marker);
    if (!run) {
      continue;
    }
    if (["queued", "in_progress", "pending", "waiting", "requested"].includes(String(run.status))) {
      return { status: "active" };
    }
    requireValid(run.status === "completed" && typeof run.conclusion === "string");
    const jobs = await attemptJobs(read, marker, run);
    const { completedAt: admittedAt } = requireMarkerStep(jobs, preflight, admittedStep);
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
    clock = combineClocks(clock, { status: "finished", startedAt, finishedAt });
    if (run.event === "workflow_dispatch") {
      markedManualRuns.add(marker.runId);
    }
  }
  return clock;
}

async function readCovered(
  read: ReadGithub,
  readMarkers: ReadMarkers,
  mainSha: string,
  currentRunId: number,
): Promise<string | null> {
  const coverage = await readMarkers(exercisedName(mainSha));
  if (!coverage.complete) {
    throw new HistoryError("incomplete-artifact-list");
  }
  for (const marker of coverage.markers) {
    requireValid(marker.runId !== currentRunId && marker.sha === mainSha);
    const run = await officialAttempt(read, marker);
    if (!run) {
      continue;
    }
    if (run.status !== "completed" || !["success", "failure"].includes(String(run.conclusion))) {
      continue;
    }
    const jobs = await attemptJobs(read, marker, run);
    requireMarkerStep(jobs, aggregate, exercisedStep);
    return mainSha;
  }
  return null;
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
    } catch {
      throw new HistoryError("request-failed");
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
  const readMarkers = createMarkerReader(readHistory, currentRunId);
  try {
    const firstMain = await readMain();
    operation = "event-context";
    requireValid(
      sha(eventSha) === eventSha && id(currentRunId) === currentRunId && Number.isSafeInteger(now),
    );
    if (firstMain !== eventSha) {
      return { previousFull: { status: "none" }, mainSha: firstMain, lastExercisedSha: null };
    }
    operation = "admission-markers";
    const markedManualRuns = new Set<number>();
    const admission = await readMarkers(admissionName);
    if (!admission.complete) {
      const previousFull = await readSkipFromShortPages(request, admission.candidate, now);
      operation = "main-ref";
      return { previousFull, mainSha: await readMain(), lastExercisedSha: null };
    }
    const marked = await readPrevious(
      readHistory,
      admission.markers,
      currentRunId,
      markedManualRuns,
    );
    // Receipt-only deployment was best effort. An older marker cannot hide a
    // more recent legacy push that executed with no admission marker.
    operation = "push-history";
    const legacy =
      marked.status === "active"
        ? ({ status: "none" } as const)
        : await readUnmarkedClock(readHistory, "push", now);
    const observed = combineClocks(marked, legacy);
    // Approved manual full runs keep their existing approval path. Their
    // best-effort marker can be absent even when the full-only jobs ran.
    operation = "manual-history";
    const manual =
      observed.status === "active"
        ? ({ status: "none" } as const)
        : await readUnmarkedClock(readHistory, "workflow_dispatch", now, markedManualRuns);
    const previousFull = combineClocks(observed, manual);
    operation = "coverage-markers";
    // Coverage cannot admit a run during cooldown. Keep the final ref check;
    // a skipped lookup provides no evidence that this SHA was exercised.
    const cadence = decideAdmission({
      now,
      eventSha,
      mainSha: firstMain,
      previousFull,
      lastExercisedSha: null,
    });
    const lastExercisedSha =
      cadence.result === "skip" &&
      (cadence.reason === "active-full" || cadence.reason === "cooldown")
        ? null
        : await readCovered(readHistory, readMarkers, firstMain, currentRunId);
    operation = "main-ref";
    const mainSha = await readMain();
    return { previousFull, mainSha, lastExercisedSha };
  } catch (error) {
    const unknown: UnknownHistory = {
      previousFull: { status: "unknown" },
      mainSha: null,
      lastExercisedSha: null,
    };
    if (error instanceof HistoryError) {
      unknown.failure = { operation, kind: error.kind };
    }
    return unknown;
  }
}
