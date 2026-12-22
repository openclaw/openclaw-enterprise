#!/usr/bin/env node

import { appendFileSync } from "node:fs";

import type { decideAdmission } from "./full-integration-admission.ts";

export const fullIntegrationLanes = Object.freeze([
  "qa-matrix",
  "docker-model",
  "k3d-model",
  "gateway-routing",
  "production-tui",
  "slack",
  "openshell",
  "helper-timeout",
  "dev-up-k3d",
  "skipper-prepared-git-installed",
  "logging-collector",
  "k3d-otel",
  "keycloak-oidc-k3d",
  "all",
] as const);

type FullIntegrationLane = (typeof fullIntegrationLanes)[number];
type ScheduleSkipReason = Extract<ReturnType<typeof decideAdmission>, { result: "skip" }>["reason"];
type PreflightResult =
  | { selectedLane: "all"; runAll: true }
  | { selectedLane: Exclude<FullIntegrationLane, "all"> | "docs"; runAll: false }
  | { selectedLane: "skip"; runAll: false; reason: ScheduleSkipReason };

type LaneInput = {
  eventName?: string | undefined;
  inputLane?: string | undefined;
  ref?: string | undefined;
  impactMode?: string;
};

type GithubRequest = {
  repository: string | undefined;
  token: string | undefined;
  path: string;
};

export type GithubReader = (request: GithubRequest) => Promise<unknown>;

type Progress = { stage: string; readFailure?: string; cooldownEligibleAt?: number };

type PreflightInput = {
  env?: NodeJS.ProcessEnv;
  github?: GithubReader;
  impactMode?: string;
};

const lanes = new Set<string | undefined>(fullIntegrationLanes);
const repository = "openclaw/openclaw-enterprise";
const approvalPolicies = {
  "integration-main-approval": { id: 26285522718, branch: "main" },
  "integration-end2end-pr": { id: 31046782019, branch: "refs/pull/*/merge" },
} as const;
const approvedTeamId = 19674117;
const credentialedLanes = new Set<FullIntegrationLane>([
  "qa-matrix",
  "docker-model",
  "k3d-model",
  "production-tui",
  "k3d-otel",
  "gateway-routing",
  "slack",
  "openshell",
]);

export function selectLane({ eventName, inputLane, ref, impactMode = "full" }: LaneInput) {
  if (eventName === "push" && ref === "refs/heads/main") {
    return impactMode === "docs" ? "docs" : "all";
  }
  if (eventName === "schedule" && ref === "refs/heads/main") {
    return "all";
  }
  if (eventName === "workflow_dispatch") {
    return inputLane;
  }
  throw new Error(`Unsupported full integration event: ${eventName}`);
}

export function assertSourceRef(ref: string | undefined) {
  if (ref !== "refs/heads/main") {
    throw new Error("Full integration must run from main at the approved github.sha.");
  }
}

function calledBy(env: NodeJS.ProcessEnv, workflow: string, file: string) {
  return (
    env.GITHUB_WORKFLOW === workflow &&
    env.GITHUB_WORKFLOW_REF === `${repository}/.github/workflows/${file}.yml@${env.GITHUB_REF}`
  );
}

export function isQaMatrixRequest(env: NodeJS.ProcessEnv) {
  return calledBy(env, "QA Matrix Requests", "qa-advisory");
}

function assertRunContext(env: NodeJS.ProcessEnv) {
  assertSourceRef(env.GITHUB_REF);
  if (env.GITHUB_REPOSITORY !== repository || env.GITHUB_REF_TYPE !== "branch") {
    throw new Error("Full integration requires this repository and the main branch.");
  }
  // Release and End2End also use this check for their main approval policy.
  const policyOnly =
    env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
    env.INPUT_LANE === "all" &&
    (calledBy(env, "Release OCE", "release-oce") || calledBy(env, "End2End", "end2end"));
  if (!isQaMatrixRequest(env) && !policyOnly) {
    throw new Error("Full integration requires an approved workflow on main.");
  }
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.GITHUB_RUN_ATTEMPT !== "1") {
    throw new Error("Manual integration reruns are refused; start a new approved dispatch.");
  }
  if (env.GITHUB_EVENT_NAME === "schedule" && env.GITHUB_RUN_ATTEMPT !== "1") {
    throw new Error("Scheduled integration reruns are refused; start a new approved dispatch.");
  }
}

function assertLane(selected: string | undefined): asserts selected is FullIntegrationLane {
  if (!lanes.has(selected)) {
    throw new Error(`Unknown lane: ${selected}`);
  }
}

function environmentsForLane(selected: FullIntegrationLane | "docs") {
  return selected === "all" || selected === "docs" || credentialedLanes.has(selected)
    ? ["integration-main"]
    : [];
}

export function requiredEnvironmentsForLane(selected: string | undefined) {
  assertLane(selected);
  return environmentsForLane(selected);
}

// Read API fields at the point the policy uses them. Missing objects and
// malformed arrays must fail in the same order as the policy checks.
function field(value: unknown, name: string | number): unknown {
  if (value == null) {
    throw new TypeError(`Cannot read properties of ${value} (reading '${name}')`);
  }
  return Reflect.get(Object(value), String(name));
}

function optionalField(value: unknown, name: string | number): unknown {
  return value == null ? undefined : field(value, name);
}

function array(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function assertBranchPolicy(
  environmentName: string,
  environment: unknown,
  policies: unknown,
  branch: string,
) {
  if (field(environment, "can_admins_bypass") !== false) {
    throw new Error(`Protected environment ${environmentName} must disable administrator bypass.`);
  }
  const policy = field(environment, "deployment_branch_policy");
  if (
    optionalField(policy, "custom_branch_policies") !== true ||
    optionalField(policy, "protected_branches") !== false
  ) {
    throw new Error(
      `Protected environment ${environmentName} must use custom ${branch}-only policy.`,
    );
  }
  const branches = optionalField(policies, "branch_policies") ?? [];
  if (
    optionalField(policies, "total_count") !== 1 ||
    field(branches, "length") !== 1 ||
    optionalField(field(branches, 0), "name") !== branch ||
    optionalField(field(branches, 0), "type") !== "branch"
  ) {
    throw new Error(
      `Protected environment ${environmentName} must allow only the ${branch} branch.`,
    );
  }
}

export function validateEnvironmentPolicy(
  environmentName: string,
  environment: unknown,
  policies: unknown,
) {
  const rules = field(environment, "protection_rules");
  if (rules != null && !array(rules)) {
    throw new TypeError("environment.protection_rules?.find is not a function");
  }
  const reviewers = rules?.find((rule) => field(rule, "type") === "required_reviewers");
  if (Number(field(optionalField(reviewers, "reviewers") ?? [], "length")) > 0) {
    throw new Error(`Protected environment ${environmentName} must not require reviewers.`);
  }
  assertBranchPolicy(environmentName, environment, policies, "main");
}

function positiveId(value: string | undefined) {
  return (
    typeof value === "string" && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
  );
}

function hasApprovedTeam(rule: unknown) {
  if (field(rule, "prevent_self_review") !== false) {
    return false;
  }
  const reviewers = field(rule, "reviewers");
  if (optionalField(reviewers, "length") !== 1) {
    return false;
  }
  const reviewer = field(reviewers, 0);
  return (
    optionalField(reviewer, "type") === "Team" &&
    optionalField(field(reviewer, "reviewer"), "id") === approvedTeamId
  );
}

export async function validateTeamApproval(
  env: NodeJS.ProcessEnv,
  github: GithubReader,
  approvalEnvironment: keyof typeof approvalPolicies,
) {
  const { id: approvalEnvironmentId, branch } = approvalPolicies[approvalEnvironment];
  if (
    !positiveId(env.GITHUB_ACTOR_ID) ||
    !positiveId(env.GITHUB_RUN_ID) ||
    !env.GITHUB_ACTOR ||
    !env.GITHUB_TRIGGERING_ACTOR ||
    env.GITHUB_ACTOR.toLowerCase() !== env.GITHUB_TRIGGERING_ACTOR.toLowerCase()
  ) {
    throw new Error(
      "Manual integration requires the same identified dispatcher and triggering actor.",
    );
  }
  const read = (path: string) => github({ repository, token: env.GITHUB_TOKEN, path });
  const environment = await read(`/environments/${approvalEnvironment}`);
  const policies = await read(`/environments/${approvalEnvironment}/deployment-branch-policies`);
  assertBranchPolicy(approvalEnvironment, environment, policies, branch);
  const protectionRules = field(environment, "protection_rules");
  if (protectionRules != null && !array(protectionRules)) {
    throw new TypeError("environment.protection_rules?.filter is not a function");
  }
  const rules = protectionRules?.filter((rule) => field(rule, "type") === "required_reviewers");
  if (
    field(environment, "id") !== approvalEnvironmentId ||
    field(environment, "name") !== approvalEnvironment ||
    rules?.length !== 1 ||
    !hasApprovedTeam(rules[0])
  ) {
    throw new Error(
      "Manual integration approval must use only the configured team and environment.",
    );
  }
  const reviews = await read(`/actions/runs/${env.GITHUB_RUN_ID}/approvals`);
  if (!array(reviews)) {
    throw new Error("Manual integration approval history is unavailable.");
  }
  const targeted = reviews.flatMap((review) => {
    const environments = field(review, "environments");
    if (environments == null) {
      return [];
    }
    if (!array(environments)) {
      throw new TypeError("review.environments?.some is not a function");
    }
    return environments.some((item) => field(item, "id") === approvalEnvironmentId)
      ? [{ review, environments }]
      : [];
  });
  const [target] = targeted;
  if (
    targeted.length !== 1 ||
    !target ||
    field(target.review, "state") !== "approved" ||
    !target.environments.some(
      (item) =>
        field(item, "id") === approvalEnvironmentId && field(item, "name") === approvalEnvironment,
    ) ||
    !matchesDispatcher(field(target.review, "user"), Number(env.GITHUB_ACTOR_ID), env.GITHUB_ACTOR)
  ) {
    throw new Error("Manual integration requires this dispatcher's approved environment review.");
  }
}

function matchesDispatcher(user: unknown, actorId: number, actor: string) {
  if (optionalField(user, "id") !== actorId || optionalField(user, "type") !== "User") {
    return false;
  }
  const login = field(user, "login");
  return typeof login === "string" && login.toLowerCase() === actor.toLowerCase();
}

function transportFailure(error: unknown) {
  // Fetch wraps network failures in TypeError. Never copy a cause or its message into a step name.
  switch (error instanceof TypeError && optionalField(error.cause, "code")) {
    case "ECONNRESET":
      return "transport-connection-reset";
    case "UND_ERR_CONNECT_TIMEOUT":
      return "transport-connect-timeout";
    case "CERT_HAS_EXPIRED":
      return "transport-certificate-expired";
    default:
      return "transport";
  }
}

async function fetchGithubJson(
  { repository, token, path }: GithubRequest,
  progress: Progress,
  retry: { available: boolean },
): Promise<unknown> {
  const url = `https://api.github.com/repos/${repository}${path}`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "openclaw-enterprise-full-integration",
  };
  let retried = false;
  function recordFailure(
    reason: "transport" | "body" | `http-${number | "other"}`,
    error?: unknown,
  ) {
    // Several reads share one admission stage. Only fixed labels can enter the public step name.
    let resource = "";
    if (path.startsWith("/actions/artifacts?")) {
      resource = "artifacts-";
    } else if (path.startsWith("/actions/runs/")) {
      resource = path.includes("/jobs?") ? "jobs-" : "attempt-";
    }
    const detail = reason === "transport" ? transportFailure(error) : reason;
    progress.readFailure = resource + (retried ? "retry-" : "") + detail;
  }

  let response = await fetch(url, { headers }).catch((error: unknown) => {
    recordFailure("transport", error);
    throw error;
  });
  // Spend the retry on at most one GET across all reads in this preflight.
  if (
    retry.available &&
    [502, 503, 504].includes(response.status) &&
    !response.headers.has("retry-after") &&
    response.headers.get("x-ratelimit-remaining") !== "0"
  ) {
    retry.available = false;
    retried = true;
    // A broken or stalled error body must not delay the replacement GET.
    void response.body?.cancel().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 250));
    response = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) }).catch(
      (error: unknown) => {
        recordFailure("transport", error);
        throw new Error("GitHub API retry failed.");
      },
    );
  }
  if (!response.ok) {
    const status = [401, 403, 404, 429, 500, 502, 503, 504].includes(response.status)
      ? response.status
      : "other";
    recordFailure(`http-${status}`);
    throw Object.assign(new Error(`GitHub API ${path} returned ${response.status}.`), {
      status: response.status,
    });
  }
  const body = await response.text().catch((error: unknown) => {
    recordFailure("body");
    if (retried) {
      throw new Error("GitHub API retry response could not be read.");
    }
    throw error;
  });
  // Repository history can replace a retired workflow index. Its response
  // must not inherit the earlier HTTP failure in admission diagnostics.
  delete progress.readFailure;
  try {
    return JSON.parse(body);
  } catch {
    // An unreadable JSON value is invalid metadata, not a failed request.
    // Discard parser text and response bytes before the caller diagnoses it.
    return null;
  }
}

export const readIntegrationMetadata: GithubReader = (request) =>
  fetchGithubJson(request, { stage: "approval" }, { available: false });

export async function validateFullIntegrationPreflight(
  input: PreflightInput = {},
): Promise<PreflightResult> {
  return evaluatePreflight(input, { stage: "unknown" });
}

async function evaluatePreflight(
  { env = process.env, github: reader, impactMode = "full" }: PreflightInput,
  progress: Progress,
): Promise<PreflightResult> {
  assertRunContext(env);
  const scheduled = env.GITHUB_EVENT_NAME === "schedule";
  const retry = { available: scheduled };
  const github: GithubReader = reader ?? ((request) => fetchGithubJson(request, progress, retry));
  const read = (path: string) =>
    github({ repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, path });
  if (scheduled) {
    const { decideAdmission } = await import("./full-integration-admission.ts");
    const { readScheduleHistory } = await import("./full-integration-schedule-history.ts");
    const now = Date.now();
    const eventSha = env.GITHUB_SHA ?? "";
    progress.stage = "history";
    const history = await readScheduleHistory(read, eventSha, Number(env.GITHUB_RUN_ID), now);
    const decision = decideAdmission({ ...history, now, eventSha });
    if (decision.result === "hold") {
      const failure = "failure" in history ? history.failure : undefined;
      // Both fields are closed enums assigned by readScheduleHistory, never API text.
      if (failure) {
        progress.stage = `history-${failure.operation}-${failure.kind}`;
      }
      const detail = failure ? ` (${failure.operation}: ${failure.kind})` : "";
      throw new Error(`Full Integration schedule could not verify admission metadata${detail}.`);
    }
    if (decision.result === "skip") {
      if (decision.reason === "cooldown" && decision.eligibleAt !== undefined) {
        progress.cooldownEligibleAt = decision.eligibleAt;
      }
      return { selectedLane: "skip", runAll: false, reason: decision.reason };
    }
  }
  progress.stage = "unknown";
  const selected = selectLane({
    eventName: env.GITHUB_EVENT_NAME,
    inputLane: env.INPUT_LANE,
    ref: env.GITHUB_REF,
    impactMode,
  });
  // Validate selection before any authorization or protected-environment reads.
  if (selected !== "docs") {
    assertLane(selected);
  }
  const required = environmentsForLane(selected);
  if (env.GITHUB_EVENT_NAME === "workflow_dispatch") {
    await validateTeamApproval(env, github, "integration-main-approval");
  }
  for (const environmentName of required) {
    progress.stage = "environment-policy";
    const environment = await github({
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
      path: `/environments/${environmentName}`,
    });
    const policies = await github({
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
      path: `/environments/${environmentName}/deployment-branch-policies`,
    });
    validateEnvironmentPolicy(environmentName, environment, policies);
  }
  if (scheduled) {
    progress.stage = "final-main";
    const current = await read("/git/ref/heads/main");
    const object =
      optionalField(current, "ref") === "refs/heads/main" ? field(current, "object") : undefined;
    const currentSha =
      optionalField(object, "type") === "commit" ? field(object, "sha") : undefined;
    if (!/^[0-9a-f]{40}$/.test(String(currentSha ?? ""))) {
      throw new Error("Full Integration schedule could not verify the current main revision.");
    }
    if (currentSha !== env.GITHUB_SHA) {
      return { selectedLane: "skip", runAll: false, reason: "stale-event" };
    }
  }
  return selected === "all"
    ? { selectedLane: selected, runAll: true }
    : { selectedLane: selected, runAll: false };
}

const scheduleSkipReasons = {
  "active-full": "Another run is still active and may be using the full suite.",
  cooldown: "The scheduler is waiting before it can start another full run.",
  "stale-event": "The scheduled commit is no longer the tip of main.",
} satisfies Record<ScheduleSkipReason, string>;

function appendScheduleSkipSummary(reason: ScheduleSkipReason, cooldownEligibleAt?: number) {
  const { GITHUB_STEP_SUMMARY: summary, GITHUB_SHA: eventSha } = process.env;
  if (!summary) {
    return;
  }
  try {
    const lines = [
      "### Full Integration skipped",
      "",
      "No integration tests ran in this scheduled workflow.",
      "",
      scheduleSkipReasons[reason],
    ];
    if (eventSha && /^[0-9a-f]{40}$/.test(eventSha)) {
      lines.push("", `Scheduled commit SHA: \`${eventSha}\``);
    }
    if (cooldownEligibleAt !== undefined) {
      lines.push(
        "",
        `The next scheduled full run can start no earlier than ${new Date(cooldownEligibleAt).toISOString()}.`,
      );
    }
    lines.push(
      "",
      `Open [QA Matrix Requests history](https://github.com/${repository}/actions/workflows/qa-advisory.yml). Check \`Execute / Full Integration Aggregate\` and the selected lane jobs.`,
      "",
    );
    appendFileSync(summary, lines.join("\n"));
  } catch {
    // A missing or unwritable summary must not affect admission.
  }
}

async function main() {
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    // The dispatcher verified the label and both merge parents. Recheck the team
    // review in the execution workflow before selecting any credentialed job.
    const { GITHUB_REF, GITHUB_OUTPUT, GITHUB_SHA } = process.env;
    if (
      process.env.GITHUB_REPOSITORY !== repository ||
      process.env.GITHUB_RUN_ATTEMPT !== "1" ||
      process.env.INPUT_LANE !== "all" ||
      !GITHUB_REF ||
      !/^refs\/pull\/[1-9]\d*\/merge$/.test(GITHUB_REF) ||
      !isQaMatrixRequest(process.env) ||
      !GITHUB_SHA ||
      process.env.GITHUB_WORKFLOW_SHA !== GITHUB_SHA ||
      !GITHUB_OUTPUT
    ) {
      throw new Error("Full Integration on a PR requires the approved merge and all lanes.");
    }
    await validateTeamApproval(process.env, readIntegrationMetadata, "integration-end2end-pr");
    appendFileSync(GITHUB_OUTPUT, "selected_lane=all\nrun_all=true\npr_rehearsal=true\n");
    return;
  }
  const progress: Progress = { stage: "unknown" };
  const result = await evaluatePreflight({}, progress).catch((error: unknown) => {
    if (process.env.GITHUB_EVENT_NAME === "schedule" && process.env.GITHUB_OUTPUT) {
      try {
        const detail = progress.readFailure ? `-${progress.readFailure}` : "";
        appendFileSync(process.env.GITHUB_OUTPUT, `failure_stage=${progress.stage}${detail}\n`);
      } catch {
        // Diagnostics must not replace the original refusal.
      }
    }
    throw error;
  });
  if (result.selectedLane === "skip") {
    const message = `Full Integration schedule skipped: ${result.reason}.`;
    console.log(
      process.env.GITHUB_ACTIONS === "true"
        ? `::notice title=Full Integration schedule::${message}`
        : message,
    );
    appendScheduleSkipSummary(result.reason, progress.cooldownEligibleAt);
  } else {
    console.log(
      process.env.GITHUB_EVENT_NAME === "workflow_dispatch"
        ? "Full Integration authorized by the dispatcher's required team approval."
        : "Full Integration authorized by scheduled admission.",
    );
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `selected_lane=${result.selectedLane}\nrun_all=${result.runAll}\n`,
    );
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(field(error, "message"));
    process.exit(1);
  });
}
