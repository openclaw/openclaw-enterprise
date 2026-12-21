// The GitHub jobs keep their own permissions and fixtures. Resolve the same
// selection before setup and when checking Advisory results after teardown.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

import { advisoryJobTitle, planEvent } from "./qa-advisory.mjs";
import { advisoryRuntimeConsumers } from "./qa-runtime-image.mjs";

function read(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

// Matrix positions identify the owners of resources and timing receipts.
// An OpenShell job that builds its own image can start before the producer.
export function advisoryJobs(invocations) {
  const consumers = new Set(advisoryRuntimeConsumers(invocations));
  const jobs = {
    openshell: [],
    "openshell-shared": [],
    "local-installation": [],
    qa: [],
    podman: [],
    "oidc-agent-chat": [],
  };
  for (const job of invocations) {
    if (job.podman) {
      jobs.podman.push(job);
    } else if (job.matrix) {
      jobs.qa.push(job);
    } else if (job.lane === "dev-up-k3d") {
      jobs["local-installation"].push(job);
    } else if (job.lane === "gateway-routing") {
      jobs["oidc-agent-chat"].push(job);
    } else {
      assert.equal(job.lane, "openshell");
      jobs[consumers.has(job) ? "openshell-shared" : "openshell"].push(job);
    }
  }
  assert.ok(jobs["oidc-agent-chat"].length <= 1, "Gateway routing shares one cluster");
  return { jobs, consumers };
}

export function advisoryMatrices(invocations) {
  const { jobs, consumers } = advisoryJobs(invocations);
  const shard = (job) => ({
    file: job.file,
    shard: basename(job.file).replace(/\.test\.(mjs|ts)$/, ""),
    title: advisoryJobTitle(job),
  });
  return {
    shared: consumers.size > 0,
    groups: {
      openshell: jobs.openshell.map(shard),
      "openshell-shared": jobs["openshell-shared"].map(shard),
      installation: jobs["local-installation"].map(shard),
      qa: jobs.qa.map((job) => ({ ...job.matrix, title: advisoryJobTitle(job) })),
    },
    podmanJobs: jobs.podman.map((job) => ({ lane: job.lane, title: advisoryJobTitle(job) })),
    routing: jobs["oidc-agent-chat"][0],
  };
}

/** @returns {ReturnType<typeof planEvent>["invocations"][number]} */
export function selectedAdvisoryJob(env) {
  const plan = planEvent(read(env.GITHUB_EVENT_PATH), env);
  assert.equal(plan.paths.join(","), env.CI_ADVISORY_PATHS);
  const { jobs, consumers } = advisoryJobs(plan.invocations);
  const job = jobs[env.GITHUB_JOB]?.[env.CI_ADVISORY_INDEX];
  assert.ok(job, "Unknown Advisory job or index");
  assert.equal(job.lane, env.CI_SELECTED_LANE);
  assert.equal(job.file, env.CI_SELECTED_TEST_FILE);
  assert.equal(job.podman, env.OCC_TEST_QA_CONTAINER_ENGINE === "podman");
  assert.equal(String(consumers.has(job)), env.CI_SHARED_RUNTIME);
  if (job.matrix) {
    assert.equal(job.matrix.installation, env.OCC_TEST_QA_INSTALLATION);
    assert.equal(job.matrix.preset, env.OCC_TEST_QA_PRESET);
    assert.equal(job.matrix.scenarios, env.OCC_TEST_QA_SCENARIOS);
  }
  return job;
}

async function resolveJob(env) {
  if (env.CI_QA_REQUEST === "advisory") {
    return selectedAdvisoryJob(env);
  }
  // These callers run a complete lane. They cannot select a focused file
  // or use another caller's configuration.
  const lane = env.CI_SELECTED_LANE;
  assert.equal(env.CI_SELECTED_TEST_FILE, "");
  assert.equal(env.CI_ADVISORY_PATHS, "");
  const suites = read("scripts/ci/test-suites.json");
  if (env.CI_QA_REQUEST === "full-integ") {
    const { fullEnd2EndLane, fullIntegrationJobs } = await import("./full-integration-plan.ts");
    const request = read(env.GITHUB_EVENT_PATH).inputs?.lane ?? "all";
    const jobs = fullIntegrationJobs(
      suites,
      read("scripts/ci/full-integration-lanes.json"),
      request,
    );
    assert.notEqual(env.GITHUB_JOB, fullEnd2EndLane);
    assert.ok(jobs[env.GITHUB_JOB]?.includes(lane));
  } else if (env.CI_QA_REQUEST === "ci") {
    const { taggedGroups } = await import("./suite-selection.ts");
    assert.ok(taggedGroups(suites).ci.includes(lane));
    if (lane === "runtime-image-fixture") {
      assert.equal(env.GITHUB_JOB, lane);
    } else {
      assert.equal(env.GITHUB_JOB, lane.startsWith("images-") ? "image-lanes" : "pr-safe");
    }
  } else {
    assert.equal(env.CI_QA_REQUEST, "observability-demo");
    assert.equal(env.GITHUB_JOB, "demo");
    assert.equal(lane, "k3d-observability-demo");
    const demo = read("scripts/ci/direct-test-callers.json")["observability-demo"];
    const { files } = read("scripts/ci/" + suites.lanes[lane]);
    assert.deepEqual(
      files.map((file) => file.path),
      demo.files,
    );
  }
  return { lane, file: "" };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const job = await resolveJob(process.env);
    console.log(`QA Matrix selection: ${job.lane} (${job.file || "whole lane"})`);
  } catch (error) {
    // Never print event fields, assertion values or filesystem paths.
    if (error instanceof SyntaxError || error?.syscall === "open" || error?.syscall === "read") {
      console.error(
        "Cannot read QA Matrix inputs. Check the event JSON, suite index and lane manifests before retrying.",
      );
    } else {
      console.error(
        "QA Matrix job does not match the requested test selection. Compare the lane, job index, configuration and shared image with the selection plan.",
      );
    }
    process.exitCode = 1;
  }
}
