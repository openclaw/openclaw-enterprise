import assert from "node:assert/strict";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { record } from "../records.ts";

function fingerprint(value: unknown) {
  assert.ok(typeof value === "string" && /^[0-9a-f]{24}$/.test(value));
  return value;
}

function distinct(value: unknown, count: number) {
  assert.ok(Array.isArray(value) && value.length === count);
  const ids = value.map(fingerprint);
  assert.equal(new Set(ids).size, count);
  return ids.join(" ");
}

async function report() {
  const {
    GITHUB_SHA: sha,
    GITHUB_RUN_ID: run,
    GITHUB_RUN_ATTEMPT: attempt,
    GITHUB_STEP_SUMMARY: summary,
    RUNNER_TEMP: root,
    OCC_TEST_FIRST_AGENT_SCENARIO: scenario,
    JOURNEY,
    CLEANUP,
    REGISTRY,
  } = process.env;
  assert.ok(
    summary &&
      root &&
      sha &&
      /^[0-9a-f]{40}$/.test(sha) &&
      run &&
      /^\d+$/.test(run) &&
      attempt === "1",
  );
  assert.ok(scenario === "first-agent/api" || scenario === "first-agent/console");
  const outcome = (value?: string) => (value === "success" ? "passed" : "failed or incomplete");
  await appendFile(
    summary,
    [
      `### ${scenario} on local-k3d with dedicated Codex and OpenShell`,
      `Commit \`${sha}\`, run ${run}, attempt ${attempt}`,
      `Journey and service cleanup **${outcome(JOURNEY)}**, cluster cleanup **${outcome(CLEANUP)}**, registry cleanup **${outcome(REGISTRY)}**\n`,
    ].join("\n\n"),
  );
  assert.ok([JOURNEY, CLEANUP, REGISTRY].every((status) => status === "success"));
  const evidence = record(
    JSON.parse(await readFile(join(root, "first-agent-api-result.json"), "utf8")),
  );
  assert.ok(evidence.scenario === scenario && evidence.target === "local-k3d");
  // An API receipt cannot qualify the browser path. Publish fixed descriptions
  // only after the browser has reopened and verified every saved view.
  const browser = scenario === "first-agent/console";
  assert.deepEqual(
    evidence.consoleProof,
    browser ? ["agent", "slack", "github", "linear"] : undefined,
  );
  assert.ok(evidence.sha === sha && evidence.run === run && evidence.attempt === attempt);
  assert.ok(evidence.onboarding === evidence.recall);
  // Print only checked fingerprints. Do not copy arbitrary service data into Markdown.
  const rows = [
    ["Installation", fingerprint(evidence.installation)],
    ["Namespace", fingerprint(evidence.namespace)],
    ["Agent", fingerprint(evidence.agent)],
    ["Deployments in order", distinct(evidence.revisions, 4)],
    ["Onboarding and recall", fingerprint(evidence.onboarding)],
    ["Slack conversations", distinct(evidence.slack, 2)],
    ["GitHub reads and sibling denials", distinct(evidence.github, 2)],
    ["Linear tool calls", distinct(evidence.linear, 2)],
  ];
  await appendFile(
    summary,
    "\n| Proof | ID fingerprints |\n| --- | --- |\n" +
      rows.map(([key, value]) => `| ${key} | \`${value}\` |`).join("\n") +
      "\n" +
      (browser
        ? "\nReopened in Console and checked the deployed Agent, one Slack channel, read-only GitHub access and enabled Linear policy.\n"
        : ""),
  );
}

report().catch(() => {
  console.error(
    "First Agent proof or cleanup failed. Check the workflow steps and start a new approved run.",
  );
  process.exitCode = 1;
});
