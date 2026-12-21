import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import {
  readIntegrationMetadata,
  validateTeamApproval,
  type GithubReader,
} from "../full-integration-preflight.ts";
import { record } from "../records.ts";

const repository = "openclaw/openclaw-enterprise";

function commit(pr: Record<string, unknown>, side: "head" | "base") {
  const ref = record(pr[side]);
  const sha = ref.sha;
  assert.ok(
    record(ref.repo).full_name === repository &&
      typeof sha === "string" &&
      /^[a-f0-9]{40}$/.test(sha),
    "Both PR commits must belong to OCE.",
  );
  return sha;
}

export function verifyPrRequest(env: NodeJS.ProcessEnv, payload: unknown, github: GithubReader) {
  return verifyLabeledPr(env, payload, github, "first-agent");
}

export function verifyFullIntegrationPrRequest(
  env: NodeJS.ProcessEnv,
  payload: unknown,
  github: GithubReader,
) {
  return verifyLabeledPr(env, payload, github, "full-integ");
}

async function verifyLabeledPr(
  env: NodeJS.ProcessEnv,
  payload: unknown,
  github: GithubReader,
  mode: "first-agent" | "full-integ",
) {
  const event = record(payload);
  const request = record(event.pull_request);
  const number = request.number;
  const sender = record(event.sender);
  const label = record(event.label).name;
  if (mode === "full-integ") {
    assert.ok(
      label === "full-integ" &&
        record(request.base).ref === "main" &&
        env.GITHUB_WORKFLOW_REF ===
          `${repository}/.github/workflows/full-integration.yml@${env.GITHUB_REF}`,
      "Apply the full-integ label to an OCE pull request that targets main.",
    );
  } else {
    const scenario = env.OCC_TEST_FIRST_AGENT_SCENARIO;
    assert.ok(
      (scenario === "first-agent/api" && label === "e2e-first-agent-api") ||
        (scenario === "first-agent/console" && label === "e2e-first-agent-console"),
      "Apply the First Agent label to a ready OCE pull request.",
    );
  }
  assert.ok(
    env.GITHUB_EVENT_NAME === "pull_request" &&
      env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_RUN_ATTEMPT === "1" &&
      typeof number === "number" &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      env.GITHUB_REF === `refs/pull/${number}/merge` &&
      env.GITHUB_SHA &&
      /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) &&
      env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
      event.action === "labeled" &&
      sender.type === "User" &&
      sender.id === Number(env.GITHUB_ACTOR_ID) &&
      request.state === "open" &&
      request.draft === false &&
      record(request.user).type === "User",
    "Apply the requested label to a ready OCE pull request.",
  );

  // GitHub enforces the team review. Require the same person to request and approve this run.
  await validateTeamApproval(env, github, "integration-end2end-pr");

  // The Slack queue and the review can both outlive the original merge commit.
  const read = async (path: string) =>
    record(await github({ repository, token: env.GITHUB_TOKEN, path }));
  const base = commit(request, "base");
  const head = commit(request, "head");
  const { parents } = await read(`/git/commits/${env.GITHUB_SHA}`);
  assert.ok(
    Array.isArray(parents) &&
      parents.length === 2 &&
      record(parents[0]).sha === base &&
      record(parents[1]).sha === head,
    "The merge parents must match the reviewed base and head.",
  );
  const current = await read(`/pulls/${number}`);
  const labels = current.labels;
  assert.ok(
    current.number === number &&
      current.state === "open" &&
      current.draft === false &&
      current.merge_commit_sha === env.GITHUB_SHA &&
      (mode !== "full-integ" || record(current.base).ref === "main") &&
      commit(current, "head") === head &&
      commit(current, "base") === base &&
      Array.isArray(labels) &&
      labels.some((item: unknown) => record(item).name === label),
    "The labeled PR changed. Review the current merge and request a new run.",
  );
}

if (import.meta.main) {
  const path = process.env.GITHUB_EVENT_PATH;
  assert.ok(path && process.env.GITHUB_TOKEN);
  const payload: unknown = JSON.parse(await readFile(path, "utf8"));
  const mode = process.argv[2];
  assert.ok(mode === undefined || mode === "full-integ");
  const verify = mode === "full-integ" ? verifyFullIntegrationPrRequest : verifyPrRequest;
  await verify(process.env, payload, readIntegrationMetadata);
}
