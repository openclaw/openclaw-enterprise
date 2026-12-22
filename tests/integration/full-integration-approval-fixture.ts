import assert from "node:assert/strict";

import type { GithubReader } from "../../scripts/ci/full-integration-preflight.ts";

export function integrationEnvironment<Patch extends object = object>(patch?: Patch) {
  return {
    name: "integration-main",
    can_admins_bypass: false,
    protection_rules: [],
    deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
    ...patch,
  };
}

export const mainOnlyPolicies = {
  total_count: 1,
  branch_policies: [{ name: "main", type: "branch" }],
};

export const mainRun = {
  GITHUB_REPOSITORY: "openclaw/openclaw-enterprise",
  GITHUB_WORKFLOW: "QA Matrix Requests",
  GITHUB_WORKFLOW_REF:
    "openclaw/openclaw-enterprise/.github/workflows/qa-advisory.yml@refs/heads/main",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_TYPE: "branch",
  GITHUB_EVENT_NAME: "push",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_RUN_ID: "123",
  GITHUB_ACTOR: "dispatcher",
  GITHUB_ACTOR_ID: "42",
  GITHUB_TRIGGERING_ACTOR: "dispatcher",
  GITHUB_TOKEN: "synthetic-workflow-token",
  INPUT_LANE: "all",
};

export const approvalEnvironment = {
  ...integrationEnvironment(),
  id: 26285522718,
  name: "integration-main-approval",
  protection_rules: [
    {
      type: "required_reviewers",
      prevent_self_review: false,
      reviewers: [{ type: "Team", reviewer: { id: 19674117 } }],
    },
  ] as const,
};
export const approvalReview = {
  state: "approved",
  environments: [{ id: 26285522718, name: "integration-main-approval" }],
  user: { id: 42, login: "dispatcher", type: "User" },
};

export function approvalApi(
  overrides: Record<string, unknown> = {},
  fetched: string[] = [],
): GithubReader {
  const responses: Record<string, unknown> = {
    "/environments/integration-main-approval": approvalEnvironment,
    "/environments/integration-main-approval/deployment-branch-policies": mainOnlyPolicies,
    "/actions/runs/123/approvals": [approvalReview],
    "/environments/integration-main": integrationEnvironment(),
    "/environments/integration-main/deployment-branch-policies": mainOnlyPolicies,
    ...overrides,
  };
  return async ({ repository, path }) => {
    assert.equal(repository, mainRun.GITHUB_REPOSITORY);
    fetched.push(path);
    assert.ok(Object.hasOwn(responses, path), `unexpected API path ${path}`);
    return responses[path];
  };
}

// Both PR workflows must verify the original merge and the same team review.
export function prApprovalFixture(labelName = "full-integ") {
  const repo = { full_name: mainRun.GITHUB_REPOSITORY };
  const pr = {
    number: 42,
    state: "open",
    draft: false,
    user: { type: "User" },
    head: { repo, sha: "b".repeat(40) },
    base: { repo, ref: "main", sha: "c".repeat(40) },
  };
  const ref = "refs/pull/42/merge";
  const sha = "a".repeat(40);
  const full = labelName === "full-integ";
  const caller = full ? "qa-advisory" : "end2end";
  const github = {
    event_name: "pull_request",
    run_attempt: "1",
    run_id: mainRun.GITHUB_RUN_ID,
    repository: repo.full_name,
    ref,
    ref_type: "branch",
    sha,
    workflow: full ? "QA Matrix Requests" : "End2End",
    workflow_ref: `${repo.full_name}/.github/workflows/${caller}.yml@${ref}`,
    workflow_sha: sha,
    event: {
      action: "labeled",
      label: { name: labelName },
      pull_request: pr,
      sender: approvalReview.user,
    },
  };
  const runEnv = {
    ...mainRun,
    GITHUB_EVENT_NAME: github.event_name,
    GITHUB_REF: ref,
    GITHUB_SHA: sha,
    GITHUB_WORKFLOW: github.workflow,
    GITHUB_WORKFLOW_REF: github.workflow_ref,
    GITHUB_WORKFLOW_SHA: sha,
  };
  const identity = { id: 31046782019, name: "integration-end2end-pr" };
  const envPath = "/environments/" + identity.name;
  const environment = { ...approvalEnvironment, ...identity };
  const current = { ...pr, merge_commit_sha: sha, labels: [github.event.label] };
  const review = { ...approvalReview, environments: [identity] };
  const approvals = "/actions/runs/123/approvals";
  const policies = envPath + "/deployment-branch-policies";
  const merge = "/git/commits/" + sha;
  const responses = {
    [envPath]: environment,
    [policies]: {
      total_count: 1,
      branch_policies: [{ type: "branch", name: "refs/pull/*/merge" }],
    },
    [approvals]: [review],
    [merge]: { parents: [{ sha: pr.base.sha }, { sha: pr.head.sha }] },
    "/pulls/42": current,
  };
  const reader = (override: Record<string, unknown> = {}) =>
    approvalApi({ ...responses, ...override });
  // A different reviewer, policy, label or revision invalidates approval while the job waits.
  const rejected = [
    { [merge]: { parents: [{ sha: pr.head.sha }, { sha: pr.base.sha }] } },
    { [envPath]: { ...environment, can_admins_bypass: true } },
    {
      [envPath]: {
        ...environment,
        protection_rules: [
          {
            ...environment.protection_rules[0],
            reviewers: [{ type: "Team", reviewer: { id: 1 } }],
          },
        ],
      },
    },
    { [policies]: { total_count: 1, branch_policies: [{ type: "branch", name: "*" }] } },
    { [approvals]: [approvalReview] },
    { [approvals]: [{ ...review, user: { ...review.user, id: 1 } }] },
    ...[
      { state: "closed" },
      { draft: true },
      { labels: [] },
      { merge_commit_sha: pr.head.sha },
      { head: pr.base },
      { base: pr.head },
    ].map((change) => ({ "/pulls/42": { ...current, ...change } })),
  ];
  return { github, runEnv, reader, current, rejected, responses };
}

/** Replay the PR metadata at the CLI's HTTP boundary, with no external requests. */
export function prMetadataReplay(responses: Record<string, unknown>) {
  const stub = `
    const responses = ${JSON.stringify(responses)};
    globalThis.fetch = async (url) => {
      const path = url.slice("https://api.github.com/repos/${mainRun.GITHUB_REPOSITORY}".length);
      if (!Object.hasOwn(responses, path)) throw new Error("Unexpected metadata request.");
      return Response.json(responses[path]);
    };
  `;
  return "data:text/javascript," + encodeURIComponent(stub);
}
