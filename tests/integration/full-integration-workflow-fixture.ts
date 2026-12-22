import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";

import { fullIntegrationJobs, scheduledFullJobs } from "../../scripts/ci/full-integration-plan.ts";
import { taggedGroups } from "../../scripts/ci/suite-selection.ts";
import { array, present, record, text } from "./full-integration-json-fixture.ts";

const kubernetes: unknown = createRequire(
  new URL("../../apps/controller/package.json", import.meta.url),
)("@kubernetes/client-node");
const loadYaml = record(kubernetes).loadYaml;

type Job = Record<string, unknown> & {
  steps?: Record<string, unknown>[];
  needs?: string | string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function optionalField(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function isJob(value: unknown): value is Job {
  return (
    isRecord(value) &&
    (value.steps === undefined || (Array.isArray(value.steps) && value.steps.every(isRecord))) &&
    (value.needs === undefined ||
      typeof value.needs === "string" ||
      (Array.isArray(value.needs) &&
        value.needs.every((name: unknown) => typeof name === "string")))
  );
}

function parseYaml(source: string) {
  assert.ok(typeof loadYaml === "function");
  return record(loadYaml(source));
}

export function parseWorkflow(source: string) {
  const workflow = parseYaml(source);
  const jobs = Object.fromEntries(
    Object.entries(record(workflow.jobs)).map(([name, job]) => {
      assert.ok(isJob(job), `Invalid job ${name}`);
      return [name, job];
    }),
  );
  return {
    ...workflow,
    on: workflow.on,
    jobs,
    concurrency: workflow.concurrency,
    env: workflow.env,
    permissions: workflow.permissions,
  };
}

export async function readWorkflow(name: string) {
  return parseWorkflow(
    await readFile(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"),
  );
}

export async function readLaneAction(name = "run-ci-lane") {
  const action = parseYaml(
    await readFile(new URL(`../../.github/actions/${name}/action.yml`, import.meta.url), "utf8"),
  );
  const steps = array(record(action.runs).steps);
  assert.ok(steps.every(isRecord));
  return steps;
}

export function selectedJobOutputs(selection: string, historical = false) {
  const read = createRequire(import.meta.url);
  const suites = structuredClone(record(read("../../scripts/ci/test-suites.json")));
  if (historical) {
    // This source predates tags, Keycloak on k3d and both private model partitions.
    const groups = taggedGroups(suites);
    delete suites.runTags;
    const lanes = record(suites.lanes);
    delete lanes["keycloak-oidc-k3d"];
    delete lanes["openshell-private-model"];
    suites.groups = { ...groups, full: groups.full.filter((lane) => lane !== "keycloak-oidc-k3d") };
  }
  const rows: unknown = read("../../scripts/ci/full-integration-lanes.json");
  const jobs =
    selection === "schedule"
      ? scheduledFullJobs(suites, rows)
      : fullIntegrationJobs(suites, rows, selection, historical);
  return { jobs: JSON.stringify(jobs) };
}

export function jobStateProgram(workflow: string) {
  const step = present(workflow.split("- name: Write selected job state")[1]);
  return present(step.match(/node <<'NODE'\n([\s\S]*?)\n\s+NODE/)?.[1]);
}

export function workflowCondition(expression: unknown, context: Record<string, unknown>): unknown {
  return runInNewContext(
    text(expression)
      .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
      .replace(/\b(needs|steps)\.([a-z][a-z0-9-]*)/g, '$1["$2"]')
      .replace(/\.outputs\.([a-z][a-z0-9_-]*)/g, '.outputs["$1"]')
      .replace(/\.([a-z][a-z0-9]*-[a-z0-9-]+)/g, '["$1"]'),
    {
      cancelled: () => false,
      fromJSON: JSON.parse,
      inputs: {},
      format: (template: string, value: string | number) => template.replace("{0}", String(value)),
      ...context,
    },
  );
}
