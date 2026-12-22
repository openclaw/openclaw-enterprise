import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import {
  verifyFullIntegrationPrRequest,
  verifyPrRequest,
} from "../../scripts/ci/end2end/pr-request.ts";
import {
  fullIntegrationLanes,
  validateFullIntegrationPreflight,
} from "../../scripts/ci/full-integration-preflight.ts";
import { taggedGroups } from "../../scripts/ci/suite-selection.ts";
import { selectQaMatrix } from "../helpers/qa-selection.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

import {
  mainRun,
  prApprovalFixture,
  prMetadataReplay,
} from "./full-integration-approval-fixture.ts";
import { array, jsonRecord, present, record, text } from "./full-integration-json-fixture.ts";
import {
  fullRequest,
  fullSchedule,
  jobStateProgram,
  optionalField,
  parseWorkflow,
  qualitySchedule,
  readLaneAction,
  readWorkflow,
  selectedJobOutputs,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";
import { fullIntegrationMatrixCase } from "./full-integration-workflow-matrix-cases.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
const fullInputs = { request: "full-integ", lane: "all", source_sha: "", patch_base: "" };
const approvalPermissions = { contents: "read", actions: "read", deployments: "read" };
const callPermissions = { ...approvalPermissions, "pull-requests": "read" };

function fullExecutionJobs(workflow: Workflow) {
  // Include the independent populated upgrade and all fixture producers.
  const aggregate = present(workflow.jobs["full-aggregate"]);
  const names = new Set([
    ...array(aggregate.needs).map(text),
    "full-aggregate",
    "openshell-build-inputs",
    "openshell-image-cache",
    "openshell-populated-upgrade",
  ]);
  return [...names].map((name) => [name, present(workflow.jobs[name])] as const);
}

function workflowGroup(workflow: Workflow, github: object, inputs: object) {
  return text(record(workflow.concurrency).group).replace(/\$\{\{[\s\S]*?\}\}/g, (expression) =>
    text(workflowCondition(expression, { github, inputs })),
  );
}

test("full integration workflow carries QA and installation outcomes into selected aggregation", async (t) => {
  const directory = await temporaryDirectory(t, "qa-aggregate-");
  const workflow = await readFile(
    new URL("../../.github/workflows/ci.yml", import.meta.url),
    "utf8",
  );
  const source = jobStateProgram(workflow);
  for (const target of [
    "qa-matrix",
    "slack",
    "dev-up-k3d",
    "keycloak-oidc-k3d",
    "skipper-prepared-git-installed",
  ]) {
    for (const lane of [target, "all"]) {
      for (const result of ["success", "failure", "cancelled", "skipped", "missing"]) {
        const needs: Record<string, { result: string; outputs?: Record<string, string> }> = {
          preflight: { result: "success", outputs: selectedJobOutputs(lane) },
        };
        if (result !== "missing") {
          needs[target] = { result };
        }
        // Execute the shipped workflow step: every selected lane must reach
        // aggregate validation, including failures and absent job outcomes.
        const process = spawnSync(globalThis.process.execPath, ["--input-type=commonjs"], {
          input: source,
          encoding: "utf8",
          env: { RUNNER_TEMP: directory, NEEDS_JSON: JSON.stringify(needs), SELECTED_LANE: lane },
        });
        assert.equal(process.status, 0, process.stderr);
        const recorded = jsonRecord(await readFile(join(directory, "needs.json"), "utf8"));
        assert.deepEqual(recorded[target], { result }, `${lane}: ${target}: ${result}`);
      }
    }
  }
  const aggregateJob = present(parseWorkflow(workflow).jobs["full-aggregate"]);
  const aggregate = present(aggregateJob.steps).find(
    (item) => item.name === "Aggregate targeted runtime results",
  );
  // A rejected reusable-workflow string still reaches failure aggregation.
  // It must remain data even when it contains shell command substitution.
  const context = {
    needs: { preflight: { result: "failure", outputs: { selected_lane: "" } } },
    inputs: { lane: '$(touch "$RUNNER_TEMP/rejected-lane-command")' },
  };
  await assert.rejects(
    validateFullIntegrationPreflight({
      env: {
        ...mainRun,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        INPUT_LANE: context.inputs.lane,
      },
    }),
    /Unknown lane/,
  );
  const requireSelection = present(aggregateJob.steps).find(
    (item) => item.name === "Require validated selection",
  );
  assert.equal(workflowCondition(present(requireSelection).if, context), true);
  const refusal = spawnSync("/bin/sh", ["-c", text(present(requireSelection).run)], {
    env: {},
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(refusal.error, undefined);
  assert.equal(refusal.status, 1, refusal.stderr);
  assert.match(refusal.stdout, /Preflight did not provide a validated selection/);
  // Independently keep the shell boundary safe even if an invalid string is
  // supplied as the selected value; validation must not be its only defense.
  context.needs.preflight.outputs.selected_lane = context.inputs.lane;
  const result = spawnSync(
    "/bin/sh",
    [
      "-c",
      text(present(aggregate).run).replace(/\$\{\{.*?\}\}/g, (expression) =>
        text(workflowCondition(expression, context)),
      ),
    ],
    {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: {
        PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
        RUNNER_TEMP: directory,
        ...Object.fromEntries(
          Object.entries(record(present(aggregate).env ?? {})).map(([name, expression]) => [
            name,
            text(workflowCondition(expression, context)),
          ]),
        ),
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.error, undefined);
  assert.notEqual(result.status, 0, "The unknown lane must fail aggregation");
  await assert.rejects(stat(join(directory, "rejected-lane-command")), { code: "ENOENT" });
});

test(
  "Full Integration runs every selected matrix lane and requires its fresh result",
  fullIntegrationMatrixCase,
);

test("split dispatcher leaves skipped ticks outside the execution queue", async () => {
  const dispatcher = await readWorkflow("qa-advisory");
  const execution = await readWorkflow("ci");
  const execute = present(dispatcher.jobs.execute);
  assert.deepEqual(
    new Set(Object.keys(dispatcher.jobs)),
    new Set([
      "quality",
      "reject-request",
      "manual-approval",
      "preflight",
      "execute",
      "reject-selection",
      "pr-approval",
      "execute-pr",
    ]),
  );
  assert.equal(present(dispatcher.jobs.preflight).concurrency, undefined);
  assert.equal(present(dispatcher.jobs["manual-approval"]).concurrency, undefined);
  assert.equal(execute.needs, "preflight");
  assert.equal(execute.uses, "./.github/workflows/ci.yml");
  const trigger = record(execution.on);
  assert.deepEqual(Object.keys(trigger).sort(), [
    "merge_group",
    "pull_request",
    "push",
    "workflow_call",
    "workflow_dispatch",
  ]);
  const callInputs = record(record(trigger.workflow_call).inputs);
  const request = record(callInputs.request);
  assert.equal(request.type, "string");
  assert.equal(request.required, true);
  assert.deepEqual(callInputs.lane, {
    type: "string",
    default: "",
  });
  assert.equal(record(execute.with).lane, "${{ inputs.lane || '' }}");
  assert.equal(record(execute.with).request, "full-integ");
  assert.equal(execute.secrets, "inherit");
  assert.deepEqual(dispatcher.permissions, {});
  assert.deepEqual(execute.permissions, callPermissions);
  assert.deepEqual(present(dispatcher.jobs.preflight).permissions, approvalPermissions);
  assert.deepEqual(
    present(execution.jobs.preflight).permissions ?? execution.permissions,
    approvalPermissions,
  );
  assert.deepEqual(execution.permissions, { contents: "read" });
  assert.equal(record(execution.env).NODE_VERSION, record(dispatcher.env).NODE_VERSION);
  assert.equal(
    workflowCondition(record(execution.env).CI, { inputs: fullInputs }),
    record(dispatcher.env).CI,
  );
  assert.equal(record(callInputs.patch_base).default, "");
  assert.equal(
    workflowCondition(record(execution.env).RELEASE_PATCH_BASE, { inputs: fullInputs }),
    "",
  );
  const preflightSteps = (workflow: ReturnType<typeof parseWorkflow>) =>
    present(present(workflow.jobs.preflight).steps);
  const selectStep = (workflow: ReturnType<typeof parseWorkflow>) =>
    present(preflightSteps(workflow).find((step) => step.id === "select"));
  // Both event types execute this TypeScript command using the pinned Node setup.
  for (const workflow of [dispatcher, execution]) {
    const steps = preflightSteps(workflow);
    const setup = present(
      steps.find(
        (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@"),
      ),
    );
    assert.equal(setup.if, undefined);
    assert.equal(record(setup.with)["node-version"], "${{ env.NODE_VERSION }}");
    assert.match(text(record(workflow.env).NODE_VERSION), /^24\./);
    assert.ok(steps.indexOf(setup) < steps.indexOf(selectStep(workflow)));
  }
  assert.equal(
    text(selectStep(dispatcher).run).trim(),
    "node scripts/ci/full-integration-preflight.ts",
  );
  assert.deepEqual(selectStep(execution), selectStep(dispatcher));
  assert.ok(!JSON.stringify(dispatcher).includes("full-integration-admitted"));
  assert.ok(
    present(present(execution.jobs.preflight).steps).some(
      (step) => optionalField(step.with, "name") === "full-integration-admitted-v1",
    ),
  );

  const github = fullRequest("schedule");
  // A skipped tick must never replace pending Full work. Both workflow-level
  // groups must be unique per request. Only the admitted job takes the lock.
  for (const workflow of [dispatcher, execution]) {
    const inputs = workflow === dispatcher ? {} : { ...fullInputs, lane: "" };
    const group = (run_id: string) => workflowGroup(workflow, { ...github, run_id }, inputs);
    assert.notEqual(group("13"), group("14"));
    assert.notEqual(group("13"), "full-integration");
  }
  const jobs = {
    dispatcher: Object.entries(dispatcher.jobs),
    execution: fullExecutionJobs(execution),
  };
  for (const [file, entries] of Object.entries(jobs)) {
    for (const [name, job] of entries) {
      assert.ok(job.if, "every Full Integration job has an explicit selection condition");
      assert.equal(
        workflowCondition(job.if, {
          github,
          needs: {
            preflight: { result: "success", outputs: { selected_lane: "skip", run_all: "false" } },
            "manual-approval": { result: "skipped" },
            "full-runtime-artifact": { result: "skipped" },
            "gateway-image-selection": { result: "skipped", outputs: {} },
            slack: { result: "skipped" },
          },
          inputs: file === "execution" ? { ...fullInputs, lane: "" } : {},
          always: () => true,
        }),
        name === "preflight",
        `skipped tick: ${file}/${name}`,
      );
    }
  }
  for (const selectedLane of ["all", "skip"]) {
    const preflight = {
      result: "success",
      outputs: { selected_lane: selectedLane, run_all: String(selectedLane === "all") },
    };
    assert.equal(
      workflowCondition(execute.if, { github, needs: { preflight } }),
      selectedLane === "all",
    );
    assert.equal(
      workflowCondition(execute.if, { github, needs: { preflight }, cancelled: () => true }),
      false,
    );
  }
  const reject = present(dispatcher.jobs["reject-selection"]);
  assert.deepEqual(reject.permissions, {});
  assert.doesNotMatch(JSON.stringify(reject), /secrets\.|actions\/checkout/);
  // Model completed-job output loss or inconsistency. A valid skipped tick
  // succeeds without the lock; every invalid decision reports failure outside it.
  for (const eventName of ["schedule", "workflow_dispatch"]) {
    for (const selectedLane of ["", "unknown-lane", "docs", "skip", "all", "gateway-routing"]) {
      const context = {
        github: fullRequest(eventName, "gateway-routing"),
        inputs: { lane: "gateway-routing" },
        needs: { preflight: { result: "success", outputs: { selected_lane: selectedLane } } },
      };
      const admitted =
        eventName === "schedule" ? selectedLane === "all" : selectedLane === "gateway-routing";
      const skippedTick = eventName === "schedule" && selectedLane === "skip";
      assert.equal(
        workflowCondition(execute.if, context),
        admitted,
        `${eventName}: ${selectedLane}`,
      );
      assert.equal(
        workflowCondition(reject.if, context),
        !admitted && !skippedTick,
        `${eventName}: ${selectedLane}`,
      );
    }
  }
  // The rejection step has no event or lane input; run its shipped shell once.
  const result = spawnSync("/bin/sh", ["-c", text(present(present(reject.steps)[0]).run)], {
    encoding: "utf8",
    timeout: 30_000,
    env: {},
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /Preflight did not publish a matching supported lane/);
  const manualDocs = {
    github: fullRequest("workflow_dispatch", "docs"),
    inputs: { lane: "docs" },
    needs: { preflight: { result: "success", outputs: { selected_lane: "docs" } } },
  };
  assert.equal(workflowCondition(execute.if, manualDocs), false);
  assert.equal(workflowCondition(reject.if, manualDocs), true);
});

test("OpenShell waits for its protected-input warm export before source builds", async (t) => {
  const execution = await readWorkflow("ci");
  const warmer = await readWorkflow("ci-image-cache");
  const inputs = present(execution.jobs["openshell-build-inputs"]);
  const producer = present(execution.jobs["openshell-image-cache"]);
  const consumer = present(execution.jobs["full-openshell"]);
  assert.deepEqual(inputs.permissions, {});
  const inputStep = present(inputs.steps).find((step) => step.id === "inputs");
  assert.equal(
    record(present(inputStep).env).NODE_BASE_IMAGE,
    "${{ vars.CONTAINER_NODE_BASE_IMAGE }}",
  );
  assert.equal(
    record(inputs.outputs)["node-base-image"],
    "${{ steps.inputs.outputs.node-base-image }}",
  );
  assert.equal(producer.uses, "./.github/workflows/ci-image-cache.yml");
  assert.equal(record(producer.with)["require-export"], true);
  assert.equal(record(producer.with)["node-base-image"], record(consumer.env).NODE_BASE_IMAGE);
  assert.equal(
    record(producer.with)["node-base-image"],
    record(consumer.env).OCC_DEVELOPMENT_NODE_BASE_IMAGE,
  );
  assert.ok(present(producer.needs).includes("openshell-build-inputs"));
  assert.ok(present(consumer.needs).includes("openshell-image-cache"));
  assert.ok(present(consumer.needs).includes("openshell-build-inputs"));
  assert.equal(record(warmer.concurrency).group, "ci-image-cache-${{ github.ref }}");
  assert.equal(record(warmer.concurrency).queue, "max");
  assert.equal(record(warmer.concurrency)["cancel-in-progress"], false);
  const warmInputs = record(record(record(warmer.on).workflow_call).inputs);
  assert.equal(record(warmInputs["require-export"]).default, false);
  const github = fullRequest("workflow_dispatch");
  const { github: pr } = prApprovalFixture();
  assert.equal(workflowCondition(inputs.environment, { github }), "integration-main");
  assert.equal(workflowCondition(inputs.environment, { github: pr }), "integration-qa-pr");
  const warm = present(warmer.jobs.warm);
  const required = { "require-export": true, source_sha: "", patch_base: "" };
  assert.equal(workflowCondition(warm.if, { github }), true);
  for (const lane of ["openshell", "all", "advisory", "slack"]) {
    assert.equal(
      workflowCondition(warm.if, {
        github: fullRequest("workflow_dispatch", lane),
        inputs: required,
      }),
      lane === "openshell" || lane === "all",
    );
  }
  for (const schedule of [fullSchedule, qualitySchedule]) {
    const run = { ...fullRequest("schedule"), event: { schedule } };
    assert.equal(
      workflowCondition(warm.if, { github: run, inputs: required }),
      schedule === fullSchedule,
    );
  }
  const source_sha = "b".repeat(40);
  const release = {
    ...github,
    workflow: "Release OCE",
    workflow_ref: github.workflow_ref.replace("qa-advisory", "release-oce"),
  };
  // The cache and shared runtime must build the patch commit. Each must also
  // receive its approved parent so checkout can verify the source.
  const patch = { source_sha, patch_base: github.sha };
  for (const selected of [producer, present(execution.jobs["full-runtime-artifact"])]) {
    for (const [input, expected] of Object.entries(patch)) {
      assert.equal(workflowCondition(record(selected.with)[input], { inputs: patch }), expected);
    }
  }
  for (const change of [
    { source_sha: github.sha, bump_patch: "true" },
    { source_sha, recovery_run_id: "9" },
  ]) {
    const event = { inputs: { publish: "true", images_only: "false", ...change } };
    const context = { github: { ...release, event }, inputs: { ...required, ...patch } };
    assert.equal(workflowCondition(warm.if, context), true);
    assert.equal(
      workflowCondition(warm.if, { ...context, inputs: { ...required, source_sha } }),
      false,
    );
  }
  for (const change of [
    {},
    { images_only: "true" },
    { recovery_run_id: "9" },
    { source_sha: github.sha },
  ]) {
    const event = { inputs: { source_sha, images_only: "false", ...change } };
    assert.equal(
      workflowCondition(warm.if, {
        github: { ...release, event },
        inputs: { ...required, source_sha },
      }),
      Object.keys(change).length === 0,
    );
  }
  assert.equal(workflowCondition(warm.if, { github: pr, inputs: required }), true);
  for (const invalid of [
    { github: { ...pr, run_attempt: "2" } },
    { github: { ...pr, workflow_ref: pr.workflow_ref.replace("qa-advisory", "ci") } },
    { github: { ...pr, workflow_ref: pr.workflow_ref.replace("qa-advisory", "full-integration") } },
    { github: { ...pr, ref: github.ref } },
    { github: { ...pr, event: { ...pr.event, label: { name: "full-qa" } } } },
    { inputs: { ...required, source_sha: github.sha } },
    { inputs: { ...required, patch_base: github.sha } },
    { inputs: { ...required, "require-export": false } },
  ]) {
    assert.equal(workflowCondition(warm.if, { github: pr, inputs: required, ...invalid }), false);
  }

  // Run the actual cache guard with a read-only main scope and synthetic write grants.
  const cache = present(present(warm.steps).find((step) => step.id === "image-cache"));
  const guard = text(record(cache.with).script);
  for (const run of [github, pr]) {
    for (const grants of [
      [],
      [github.ref],
      [pr.ref],
      [github.ref, pr.ref],
      ["refs/pull/9/merge"],
    ]) {
      const scopes = grants.map((Scope) => ({ Scope, Permission: 3 }));
      if (!grants.includes(github.ref)) {
        scopes.push({ Scope: github.ref, Permission: 1 });
      }
      const claims = Buffer.from(JSON.stringify({ ac: JSON.stringify(scopes) })).toString(
        "base64url",
      );
      const token = `synthetic.${claims}.fixture`;
      const outputs = new Map<string, string>();
      const expose = () =>
        runInNewContext(guard, {
          Buffer,
          context: { ref: run.ref, eventName: run.event_name, payload: pr.event },
          process: {
            env: {
              ACTIONS_RUNTIME_TOKEN: token,
              ACTIONS_RESULTS_URL: "https://cache.example.test/",
            },
          },
          core: {
            info: () => undefined,
            setSecret: () => undefined,
            setOutput: outputs.set.bind(outputs),
          },
        });
      if (grants.length === 1 && grants[0] === run.ref) {
        expose();
        assert.equal(outputs.get("token"), token);
      } else {
        assert.throws(expose, /only writable image cache scope/);
        assert.equal(outputs.size, 0);
      }
    }
  }
  for (const [run, selection] of [
    [pr, "all"],
    [github, "all"],
    [github, "openshell"],
    [github, "gateway-routing"],
    [github, "skip"],
  ] as const) {
    const needs = {
      preflight: {
        result: "success",
        outputs: { selected_lane: selection, pr_rehearsal: run === pr ? "true" : "" },
      },
      "openshell-build-inputs": {
        result: "success",
        outputs: {
          "node-base-image": `docker.io/library/node:24-bookworm@sha256:${"a".repeat(64)}`,
        },
      },
      "openshell-image-cache": { result: "success", outputs: { "source-sha": run.sha } },
    };
    const context = { github: run, needs, inputs: { ...fullInputs, lane: selection } };
    const selectedBase = needs["openshell-build-inputs"].outputs["node-base-image"];
    assert.equal(
      workflowCondition(record(producer.with)["node-base-image"], { needs }),
      selectedBase,
    );
    assert.equal(workflowCondition(record(consumer.env).NODE_BASE_IMAGE, { needs }), selectedBase);
    assert.equal(
      workflowCondition(record(consumer.env).OCC_DEVELOPMENT_NODE_BASE_IMAGE, { needs }),
      selectedBase,
    );
    const selected = ["all", "openshell"].includes(selection);
    for (const job of [inputs, producer, consumer]) {
      assert.equal(workflowCondition(job.if, context), selected);
    }
    for (const result of ["failure", "cancelled", "skipped"]) {
      needs["openshell-image-cache"].result = result;
      assert.equal(workflowCondition(consumer.if, context), false);
    }
    needs["openshell-image-cache"] = {
      result: "success",
      outputs: { "source-sha": "b".repeat(40) },
    };
    assert.equal(workflowCondition(consumer.if, context), false);
    needs["openshell-build-inputs"].result = "failure";
    assert.equal(workflowCondition(producer.if, context), false);
  }
  // The actual resolver must not publish a missing or multiline environment value.
  const dir = await temporaryDirectory(t, "openshell-warm-inputs-");
  const output = join(dir, "output");
  const script = text(present(inputStep).run);
  for (const value of ["", "image\nother=value", "image\rother=value"]) {
    const result = spawnSync("bash", ["-e", "-c", script], {
      env: { PATH: process.env.PATH, NODE_BASE_IMAGE: value, GITHUB_OUTPUT: output },
    });
    assert.notEqual(result.status, 0);
  }
  assert.equal(
    spawnSync("bash", ["-e", "-c", script], {
      env: { PATH: process.env.PATH, NODE_BASE_IMAGE: "protected-base", GITHUB_OUTPUT: output },
    }).status,
    0,
  );
  assert.equal(await readFile(output, "utf8"), "node-base-image=protected-base\n");
});

type Workflow = ReturnType<typeof parseWorkflow>;

function assertRequestRouting(workflow: Workflow, execution: Workflow) {
  assert.equal(record(workflow).name, mainRun.GITHUB_WORKFLOW);
  const quality = present(workflow.jobs.quality);
  const reject = present(workflow.jobs["reject-request"]);
  const qualityInputs = { request: "advisory", lane: "", source_sha: "", patch_base: "" };
  assert.equal(quality.uses, "./.github/workflows/ci.yml");
  assert.deepEqual(quality.with, { request: "advisory" });
  assert.deepEqual(Object.keys(record(quality.secrets)).sort(), [
    "CODEX_ACCESS_TOKEN",
    "OPENAI_API_KEY",
  ]);
  assert.deepEqual(reject.permissions, {});
  assert.doesNotMatch(JSON.stringify(reject), /secrets\.|actions\/checkout/);
  assert.equal(
    spawnSync("/bin/sh", ["-c", text(present(reject.steps)[0]?.run)], { env: {} }).status,
    1,
  );

  // The two schedules and manual requests share a dispatcher. Exercise both
  // entry points to detect a second installation or a missing approval.
  const check = (
    github: object,
    inputs: object,
    lane: string,
    full: boolean,
    advisory: boolean,
  ) => {
    const context = { github, inputs };
    const preflight = present(execution.jobs.preflight);
    const eligibility = present(execution.jobs.eligibility);
    assert.equal(workflowCondition(quality.if, context), advisory);
    assert.equal(workflowCondition(eligibility.if, { github, inputs: qualityInputs }), advisory);
    assert.equal(
      workflowCondition(eligibility.if, { github, inputs: { ...fullInputs, lane } }),
      false,
    );
    assert.equal(
      workflowCondition(preflight.if, { github, inputs: { ...fullInputs, lane } }),
      full,
    );
    assert.equal(workflowCondition(preflight.if, { github, inputs: qualityInputs }), false);
  };
  for (const schedule of [fullSchedule, qualitySchedule, "0 4 * * *"]) {
    const github = { ...fullRequest("schedule"), event: { schedule } };
    check(github, {}, "", schedule === fullSchedule, schedule === qualitySchedule);
    assert.equal(
      workflowCondition(present(workflow.jobs.preflight).if, {
        github,
        needs: { "manual-approval": { result: "skipped" } },
      }),
      schedule === fullSchedule,
    );
  }
  const path = "agent/chat";
  const file = "tests/integration/dev-up-k3d-real.test.mjs";
  for (const [lane, paths, test_file, valid] of [
    ...fullIntegrationLanes.map((lane) => [lane, "", "", true] as const),
    ["advisory", "", "", true],
    ["advisory", path, "", true],
    ["advisory", "", file, true],
    ["advisory", path, file, false],
    ["all", path, "", false],
    ["openshell", "", file, false],
    ["", "", "", false],
  ] as const) {
    const inputs = { lane, paths, test_file };
    const github = { ...fullRequest("workflow_dispatch"), event: { inputs } };
    const full = valid && lane !== "advisory";
    check(github, inputs, lane, full, valid && !full);
    const context = {
      github,
      inputs,
      needs: {
        "manual-approval": { result: "success" },
        preflight: { result: "success", outputs: { selected_lane: lane } },
      },
    };
    assert.equal(workflowCondition(reject.if, context), !valid);
    for (const id of ["manual-approval", "preflight", "execute"]) {
      assert.equal(workflowCondition(present(workflow.jobs[id]).if, context), full, id);
    }
  }
  // Both labels can remain on the PR. Only the label added now starts work.
  const { github: pr } = prApprovalFixture();
  const labels = [{ name: "full-integ" }, { name: "full-qa" }];
  for (const label of [...labels, { name: "unrelated" }]) {
    const event = { ...pr.event, label, pull_request: { ...pr.event.pull_request, labels } };
    check({ ...pr, event }, {}, "all", label.name === "full-integ", label.name === "full-qa");
  }
  const ciGroup = workflowGroup(execution, pr, {});
  const fullGroup = workflowGroup(execution, pr, fullInputs);
  assert.notEqual(fullGroup, ciGroup);
  assert.notEqual(workflowGroup(workflow, pr, {}), fullGroup);
  for (const root of [execution, workflow]) {
    assert.equal(
      workflowCondition(record(root.concurrency)["cancel-in-progress"], {
        github: pr,
        inputs: root === execution ? fullInputs : {},
      }),
      false,
    );
  }
  // Even stale successful Full outputs cannot start a Full aggregate in Quality or CI.
  for (const inputs of [qualityInputs, {}]) {
    assert.equal(
      workflowCondition(present(execution.jobs["full-aggregate"]).if, {
        github: fullRequest("workflow_dispatch"),
        inputs,
        always: () => true,
        needs: { preflight: { result: "success", outputs: { selected_lane: "all" } } },
      }),
      false,
    );
    assert.equal(
      workflowCondition(record(execution.env).OCC_CI_FULL_INTEGRATION, { inputs }),
      false,
    );
  }
  assert.equal(
    workflowCondition(record(execution.env).OCC_CI_FULL_INTEGRATION, { inputs: fullInputs }),
    true,
  );
}

function assertLaneAdmission(workflow: Workflow, execution: Workflow) {
  const jobs = fullExecutionJobs(execution).filter(
    ([name]) => name !== "preflight" && name !== "full-aggregate",
  );
  jobs.push(["execute", present(workflow.jobs.execute)]);
  const { github: pr } = prApprovalFixture();
  assert.ok(jobs.length > 0);
  const schedule = selectedJobOutputs("schedule");
  const all = selectedJobOutputs("all");
  const coveredElsewhere = new Set([
    "image-lanes-same-sha",
    "full-runtime-image-fixture",
    "dev-up-k3d",
  ]);
  for (const [name, job] of jobs) {
    assert.ok(job.needs?.includes("preflight"), `${name}: must wait for admission`);
    for (const event_name of ["schedule", "workflow_dispatch", "pull_request"]) {
      const rehearsal = event_name === "pull_request";
      const lane =
        name === "logging-collector" && event_name === "workflow_dispatch" ? name : "all";
      const github = rehearsal ? pr : fullRequest(event_name, lane);
      const needs = {
        preflight: {
          result: "success",
          outputs: {
            selected_lane: lane,
            ...(event_name === "schedule" ? schedule : all),
            run_all: "true",
            has_keycloak_oidc_k3d: "true",
            pr_rehearsal: rehearsal ? "true" : "",
          },
        },
        slack: { result: "success" },
        "full-runtime-artifact": { result: "success" },
        "openshell-build-inputs": { result: "success" },
        "openshell-image-cache": { result: "success", outputs: { "source-sha": "a".repeat(40) } },
        "gateway-image-selection": {
          result: "success",
          outputs: { "use-runtime-artifact": "true" },
        },
      };
      const context = {
        github,
        needs,
        inputs: { ...fullInputs, lane: event_name === "schedule" ? "" : lane },
      };
      if (rehearsal && name === "execute") {
        // A PR approval must never enter the main queue or inherit its secrets.
        assert.equal(workflowCondition(job.if, context), false);
        continue;
      }
      // Full runs include logging-collector in the matrix. Only a targeted dispatch
      // starts that lane independently.
      assert.equal(
        workflowCondition(job.if, context),
        name === "openshell-populated-upgrade"
          ? event_name === "schedule"
          : event_name === "workflow_dispatch" ||
              (name !== "logging-collector" &&
                !(event_name === "schedule" && coveredElsewhere.has(name))),
        `${name}: first attempt on ${event_name}`,
      );
      if (job.environment) {
        const prEnvironment = name === "slack" ? "integration-end2end-pr" : "integration-qa-pr";
        assert.equal(
          workflowCondition(job.environment, context),
          rehearsal ? prEnvironment : "integration-main",
          name,
        );
      }
      if (rehearsal) {
        const outputs = { ...needs.preflight.outputs, pr_rehearsal: "" };
        assert.equal(
          workflowCondition(job.if, {
            ...context,
            needs: { ...needs, preflight: { result: "success", outputs } },
          }),
          false,
          `${name}: missing PR admission`,
        );
      }
      // A failed preflight must block execution even when it publishes lane outputs.
      assert.equal(
        workflowCondition(job.if, {
          ...context,
          needs: { ...needs, preflight: { ...needs.preflight, result: "failure" } },
        }),
        false,
        `${name}: failed preflight on ${event_name}`,
      );
      // A partial all-lanes selection must also be refused after failed preflight.
      assert.equal(
        workflowCondition(job.if, {
          ...context,
          needs: { ...needs, preflight: { result: "failure", outputs: { selected_lane: "all" } } },
        }),
        false,
        `${name}: failed preflight with partial outputs on ${event_name}`,
      );
      assert.equal(
        workflowCondition(job.if, {
          ...context,
          needs: {
            ...needs,
            preflight: { result: "success", outputs: { selected_lane: "skip", run_all: "false" } },
          },
        }),
        false,
        `${name}: skipped admission`,
      );
      assert.equal(
        workflowCondition(job.if, { ...context, github: { ...github, run_attempt: "2" } }),
        false,
        `${name}: use a new approved dispatch to retry`,
      );
      for (const patch of [
        { repository: "other/repository" },
        ...(rehearsal
          ? [{ event_name: "push" }]
          : [{ ref: "refs/tags/main", ref_type: "tag" }, { event_name: "pull_request" }]),
      ]) {
        assert.equal(
          workflowCondition(job.if, { ...context, github: { ...github, ...patch } }),
          false,
          `${name}: ${JSON.stringify(patch)}`,
        );
      }
    }
  }
}

function assertScheduledAdmission(execution: Workflow) {
  const scheduled = fullRequest("schedule");
  const group = (github: object, lane: string) =>
    workflowCondition(record(present(execution.jobs.preflight).concurrency).group, {
      github,
      inputs: { ...fullInputs, lane },
      format: (template: string, value: string) => template.replace("{0}", value),
    });
  const approved = { ...scheduled, event_name: "workflow_dispatch", run_id: "9" };
  assert.equal(group(scheduled, ""), group(approved, "all"));
  assert.notEqual(group(scheduled, ""), group(approved, "docker-model"));
  assert.notEqual(group(scheduled, ""), group(prApprovalFixture().github, "all"));
  assert.equal(record(present(execution.jobs.preflight).concurrency).queue, "max");
  const receiptGate = present(present(execution.jobs.preflight).steps).find(
    (step) => step.name === "Require scheduled admission receipt",
  );
  assert.ok(receiptGate);
  for (const outcome of ["failure", "skipped", "success"]) {
    assert.equal(
      workflowCondition(receiptGate.if, {
        github: scheduled,
        steps: {
          select: { outputs: { run_all: "true" } },
          "confirm-admission-marker": { outcome },
        },
      }),
      outcome !== "success",
    );
  }
  const aggregate = present(execution.jobs["full-aggregate"]);
  assert.equal(
    workflowCondition(aggregate.if, {
      github: scheduled,
      inputs: { ...fullInputs, lane: "" },
      needs: { preflight: { result: "success", outputs: { selected_lane: "skip" } } },
      always: () => true,
    }),
    false,
  );
}

function assertManualAdmission(workflow: Workflow) {
  const manual = present(workflow.jobs["manual-approval"]);
  assert.equal(manual.environment, "integration-main-approval");
  assert.deepEqual(manual.permissions, {});
  assert.doesNotMatch(JSON.stringify(manual), /secrets\.|actions\/checkout/);
  const github = fullRequest("schedule");
  assert.equal(
    workflowCondition(present(workflow.jobs.preflight).if, {
      github,
      needs: { "manual-approval": { result: "skipped" } },
    }),
    true,
  );
  for (const event_name of ["schedule", "workflow_dispatch"]) {
    assert.equal(
      workflowCondition(present(workflow.jobs.preflight).if, {
        github: { ...fullRequest(event_name), run_attempt: "2" },
        inputs: { lane: event_name === "schedule" ? "" : "all" },
        needs: { "manual-approval": { result: "skipped" } },
      }),
      true,
      "Retries reach preflight so refused manual reruns cannot silently skip every job",
    );
  }
  assert.equal(
    workflowCondition(manual.if, {
      github: { ...fullRequest("workflow_dispatch"), run_attempt: "2" },
      inputs: { lane: "all" },
    }),
    false,
  );
  // Run the shipped preflight command: manual retries must report failure while
  // the approval and expensive execution jobs remain excluded above.
  const select = present(present(workflow.jobs.preflight).steps).find(
    (step) => step.id === "select",
  );
  const refused = spawnSync("/bin/sh", ["-c", text(present(select).run)], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      ...mainRun,
      PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_RUN_ATTEMPT: "2",
    },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(refused.error, undefined);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /Manual integration reruns are refused/);
  for (const result of ["skipped", "failure", "cancelled", "success"]) {
    assert.equal(
      workflowCondition(present(workflow.jobs.preflight).if, {
        github: fullRequest("workflow_dispatch"),
        inputs: { lane: "all" },
        needs: { "manual-approval": { result } },
      }),
      result === "success",
    );
  }
}

// A missing test account must never fall back to a repository or main credential.
function assertPrCredential(
  expression: unknown,
  scope: "secrets" | "vars",
  context: Record<string, unknown>,
  labeled: Record<string, unknown>,
) {
  const main = new Proxy({}, { get: (_, key) => String(key) });
  const original = text(workflowCondition(expression, { ...context, [scope]: main }));
  const key = "OCE_PR_" + original.replace(/^(OCE_|OCC_TEST_)/, "");
  const prScope = [
    "OCC_TEST_OPENAI_MODEL",
    "OCC_TEST_QA_CODEX_MODEL",
    "OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES",
    "OCC_TEST_FIRST_AGENT_LINEAR_CONNECTED",
  ].includes(original)
    ? "vars"
    : "secrets";
  const mainOnly = { vars: {}, secrets: {}, [scope]: { [original]: "main" } };
  const prOnly = { vars: {}, secrets: {}, [prScope]: { [key]: "pr" } };
  assert.equal(workflowCondition(expression, { ...labeled, ...prOnly }), "pr");
  assert.ok(!workflowCondition(expression, { ...labeled, ...mainOnly }));
  assert.ok(!workflowCondition(expression, { ...context, ...prOnly }));
  const both = {
    vars: { ...mainOnly.vars, ...prOnly.vars },
    secrets: { ...mainOnly.secrets, ...prOnly.secrets },
  };
  assert.equal(workflowCondition(expression, { ...labeled, ...both }), "pr");
  assert.equal(workflowCondition(expression, { ...context, ...both }), "main");
}

async function assertPrSelection(workflow: Workflow, execution: Workflow, directory: string) {
  const { runEnv, github, responses } = prApprovalFixture();
  const event = join(directory, "event.json");
  const output = join(directory, "selection");
  const refusedOutput = join(directory, "refused-selection");
  await writeFile(event, JSON.stringify(github.event));
  // Exercise both workflow entry points. A lost approval while queued must block
  // selection even if the dispatcher already approved the same merge.
  const run = (command: unknown, metadata: Record<string, unknown>, destination: string) => {
    const [node, ...args] = text(command).trim().split(/\s+/);
    assert.equal(node, "node");
    const result = spawnSync(process.execPath, ["--import", prMetadataReplay(metadata), ...args], {
      cwd: repositoryRoot,
      env: { ...runEnv, GITHUB_EVENT_PATH: event, GITHUB_OUTPUT: destination },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  };
  const approval = present(workflow.jobs["pr-approval"]?.steps?.find((step) => step.run));
  const preflight = present(execution.jobs.preflight);
  const select = present(preflight.steps?.find((step) => step.id === "select"));
  const approved = run(approval.run, responses, join(directory, "approval"));
  assert.equal(approved.status, 0, approved.stderr);
  const refused = run(
    select.run,
    { ...responses, "/actions/runs/123/approvals": [] },
    refusedOutput,
  );
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /approved environment review/);
  await assert.rejects(readFile(refusedOutput), { code: "ENOENT" });
  const selected = run(select.run, responses, output);
  assert.equal(selected.status, 0, selected.stderr);
  const outputs = Object.fromEntries(
    (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  const steps = { select: { outputs } };
  for (const [name, value] of Object.entries({
    selected_lane: "all",
    run_all: "true",
    pr_rehearsal: "true",
  })) {
    assert.equal(workflowCondition(record(preflight.outputs)[name], { steps }), value, name);
  }
}

async function assertPrAdmission(workflow: Workflow, execution: Workflow) {
  const { github, runEnv, reader, current, rejected } = prApprovalFixture();
  const { event } = github;
  const pr = event.pull_request;
  const approval = present(workflow.jobs["pr-approval"]);
  const execute = present(workflow.jobs["execute-pr"]);
  const preflight = present(execution.jobs.preflight);
  const inputs = fullInputs;
  assert.equal(approval.environment, "integration-end2end-pr");
  assert.doesNotMatch(JSON.stringify(approval), /secrets\./);
  assert.equal(execute.needs, "pr-approval");
  assert.equal(execute.uses, present(workflow.jobs.execute).uses);
  assert.deepEqual(execute.with, { request: "full-integ", lane: "all" });
  assert.deepEqual(execute.permissions, callPermissions);
  assert.deepEqual(approval.permissions, callPermissions);
  // A reusable workflow receives empty environment secrets if the caller omits them.
  // Check both sides of the call and reject broad inheritance on the PR path.
  const allowed = [
    "OPENAI_API_KEY",
    "CODEX_ACCESS_TOKEN",
    "OCE_PR_OPENAI_API_KEY",
    "OCE_PR_QA_SLACK_CHANNEL_ID",
    "OCE_PR_SLACK_SENDER_TOKEN",
    "OCE_PR_SLACK_APP_TOKEN",
    "OCE_PR_SLACK_BOT_TOKEN",
  ];
  const declared = record(record(record(execution.on).workflow_call).secrets);
  const passed = record(execute.secrets);
  assert.deepEqual(Object.keys(passed).sort(), allowed.toSorted());
  const secrets = Object.fromEntries(allowed.map((key) => [key, key]));
  for (const key of allowed) {
    assert.equal(record(declared[key]).required, false);
    assert.equal(workflowCondition(passed[key], { secrets }), key);
  }
  const slack = record(present(execution.jobs.slack).env);
  const manual = { github: { event_name: "workflow_dispatch" } };
  for (const name of [
    "OPENAI_API_KEY",
    "OCC_TEST_SLACK_SENDER_BOT_TOKEN",
    "SLACK_APP_TOKEN",
    "SLACK_BOT_TOKEN",
  ]) {
    assertPrCredential(slack[name], "secrets", manual, { github });
  }
  for (const name of ["OCC_TEST_OPENAI_MODEL", "OCC_TEST_SLACK_CHANNEL_ID"]) {
    assertPrCredential(slack[name], "vars", manual, { github });
  }
  assert.equal(workflowCondition(approval.if, { github }), true);
  assert.equal(workflowCondition(preflight.if, { github, inputs }), true);
  for (const result of ["success", "cancelled", "skipped", "failure"]) {
    const needs = { "pr-approval": { result } };
    assert.equal(workflowCondition(execute.if, { github, needs }), result === "success");
  }

  // An unrelated label, fork, rerun or different merge cannot even request approval.
  for (const change of [
    { event_name: "pull_request_target" },
    { run_attempt: "2" },
    { ref: mainRun.GITHUB_REF },
    { workflow_sha: pr.head.sha },
    { event: { ...event, action: "synchronize" } },
    { event: { ...event, label: { name: "full-qa" } } },
    { event: { ...event, sender: { type: "Bot" } } },
    ...[
      { user: { type: "Bot" } },
      { draft: true },
      { base: { ...pr.base, ref: "other" } },
      { head: { ...pr.head, repo: { full_name: "fork/oce" } } },
    ].map((patch) => ({ event: { ...event, pull_request: { ...pr, ...patch } } })),
  ]) {
    const invalid = { github: { ...github, ...change }, inputs };
    assert.equal(workflowCondition(approval.if, invalid), false, JSON.stringify(change));
    assert.equal(workflowCondition(preflight.if, invalid), false, JSON.stringify(change));
  }
  // A PR cannot acquire a targeted lane or substitute a release source.
  for (const change of [
    { request: "advisory" },
    { lane: "slack" },
    { source_sha: pr.base.sha },
    { patch_base: pr.base.sha },
  ]) {
    assert.equal(
      workflowCondition(preflight.if, { github, inputs: { ...inputs, ...change } }),
      false,
    );
  }
  const other = prApprovalFixture("e2e-first-agent-api");
  // A label from the retired dispatcher or First Agent cannot authorize Full.
  for (const workflow_ref of [
    other.github.workflow_ref,
    github.workflow_ref.replace("qa-advisory", "full-integration"),
  ]) {
    assert.equal(
      workflowCondition(preflight.if, { github: { ...github, workflow_ref }, inputs }),
      false,
    );
    await assert.rejects(
      verifyFullIntegrationPrRequest(
        { ...runEnv, GITHUB_WORKFLOW_REF: workflow_ref },
        event,
        reader(),
      ),
      /Apply the full-integ label/,
    );
  }
  await assert.rejects(
    verifyFullIntegrationPrRequest(runEnv, other.github.event, reader()),
    /Apply the full-integ label/,
  );
  // The original label and approval can outlive a base change, even at the same commit.
  for (const override of [
    ...rejected,
    { "/pulls/42": { ...current, base: { ...current.base, ref: "other" } } },
  ]) {
    await assert.rejects(
      verifyFullIntegrationPrRequest(runEnv, event, reader(override)),
      /merge parents|administrator bypass|Manual integration|must allow only|labeled PR changed/,
    );
  }

  // A passing PR aggregate must never suppress a scheduled run or qualify a release.
  const aggregate = present(execution.jobs["full-aggregate"]);
  const outputs = { selected_lane: "all", run_all: "true", pr_rehearsal: "true" };
  const context = {
    github,
    inputs,
    needs: { preflight: { result: "success", outputs } },
    steps: {
      select: { outputs },
      "aggregate-full": { outcome: "success", outputs: { full_coverage_exercised: "true" } },
    },
    always: () => true,
    success: () => true,
  };
  assert.equal(workflowCondition(aggregate.if, context), true);
  for (const id of ["prepare-admission-marker", "coverage-marker", "qualified"]) {
    const step = present(
      [...present(preflight.steps), ...present(aggregate.steps)].find((s) => s.id === id),
    );
    assert.equal(workflowCondition(step.if, context), false, id);
  }
}

test("workflow gates scheduled and approved manual attempts before starting lanes", async (t) => {
  const workflow = await readWorkflow("qa-advisory");
  const triggers = record(workflow.on);
  assert.deepEqual(Object.keys(triggers).sort(), ["pull_request", "schedule", "workflow_dispatch"]);
  assert.deepEqual(
    array(triggers.schedule)
      .map((entry) => record(entry).cron)
      .sort(),
    [qualitySchedule, fullSchedule].sort(),
  );
  assert.deepEqual(triggers.pull_request, {
    types: ["opened", "reopened", "synchronize", "labeled"],
  });
  const execution = await readWorkflow("ci");
  assertRequestRouting(workflow, execution);
  assertLaneAdmission(workflow, execution);
  assertScheduledAdmission(execution);
  assertManualAdmission(workflow);
  await assertPrAdmission(workflow, execution);
  await assertPrSelection(workflow, execution, await temporaryDirectory(t, "full-pr-admission-"));

  // The populated rehearsal needs its own API and Worker and writes a real
  // Installation. Only an admitted automatic run on main can start it.
  const rehearsal = present(execution.jobs["openshell-populated-upgrade"]);
  const github = fullRequest("schedule");
  const preflight = { result: "success", outputs: { run_all: "true", selected_lane: "all" } };
  for (const [event, admitted, expected] of [
    [github, preflight, true],
    [{ ...github, event_name: "workflow_dispatch" }, preflight, false],
    [{ ...github, event_name: "pull_request" }, preflight, false],
    [{ ...github, run_attempt: "2" }, preflight, false],
    [github, { ...preflight, outputs: { run_all: "false", selected_lane: "skip" } }, false],
  ] as const) {
    assert.equal(
      workflowCondition(rehearsal.if, {
        github: event,
        inputs: { ...fullInputs, lane: "" },
        needs: { preflight: admitted },
      }),
      expected,
    );
  }
  assert.ok(
    !present(present(execution.jobs["full-aggregate"]).needs).includes(
      "openshell-populated-upgrade",
    ),
  );

  // Without its own deadline the runner stops preparation and the test after 30
  // minutes. The deadline starts with the job, is longer than the test file's limit,
  // and ends early enough to clean up and upload the evidence.
  const steps = present(rehearsal.steps);
  const deadline = present(steps[0]);
  assert.equal(deadline.id, "deadline");
  const output = join(await temporaryDirectory(t, "populated-upgrade-deadline-"), "output");
  const started = Date.now();
  assert.equal(
    spawnSync("bash", ["-e", "-c", text(deadline.run)], {
      env: { PATH: process.env.PATH, GITHUB_OUTPUT: output },
    }).status,
    0,
  );
  const budget = Number(/^ms=(\d+)\n$/.exec(await readFile(output, "utf8"))?.[1]) - started;
  const lane = record(
    present(steps.find(({ name }) => name === "Run the populated upgrade and collect its duration"))
      .env,
  );
  assert.equal(lane.CI_RUNNER_DEADLINE_MS, "${{ steps.deadline.outputs.ms }}");
  const fileTimeout = Number(lane.CI_RUNNER_TEST_TIMEOUT_MS);
  assert.ok(budget > fileTimeout, "the deadline must be later than the file limit");
  assert.ok(
    budget <= (Number(rehearsal["timeout-minutes"]) - 5) * 60_000,
    "the job must also allow cleanup and the evidence upload",
  );
});

test("End2End accepts only approved bootstrap pairs and requires matching proof and teardown", async (t) => {
  const { on, jobs } = await readWorkflow("end2end");
  assert.deepEqual(Object.keys(record(on)).sort(), [
    "pull_request",
    "workflow_call",
    "workflow_dispatch",
  ]);
  assert.deepEqual(record(on).pull_request, { types: ["labeled"] });
  const selection = text(present(present(jobs.select).steps)[0]?.run);
  const steps = present(present(jobs.bootstrap).steps);
  const result = text(steps.at(-1)?.run);
  const directory = await temporaryDirectory(t, "bootstrap-request-");
  const run = (program: string, env: NodeJS.ProcessEnv) => {
    const child = spawnSync("bash", ["-c", program], {
      cwd: repositoryRoot,
      env: { PATH: process.env.PATH, ...env },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(child.error);
    return child.status;
  };
  const request = {
    ...mainRun,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_SHA: "a".repeat(40),
    GITHUB_WORKFLOW_SHA: "a".repeat(40),
    RUNNER_TEMP: directory,
    GITHUB_STEP_SUMMARY: join(directory, "summary"),
  };
  const artifact = {
    ...request,
    ARTIFACT_ID: "1",
    OCC_CI_RUNTIME_ARTIFACT_SOURCE_SHA: request.GITHUB_SHA,
    OCC_CI_RUNTIME_ARTIFACT_SHA256: "b".repeat(64),
    OCC_CI_RUNTIME_ARTIFACT_RUN_ID: request.GITHUB_RUN_ID,
    OCC_CI_RUNTIME_ARTIFACT_ATTEMPT: "1",
  };
  // Both jobs must reject a stale producer before checkout and local actions.
  for (const selected of [steps, present(present(jobs["first-agent"]).steps)]) {
    const gate = text(selected[0]?.run);
    assert.equal(run(gate, artifact), 0);
    for (const change of [
      { ARTIFACT_ID: "" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { OCC_CI_RUNTIME_ARTIFACT_SOURCE_SHA: "c".repeat(40) },
      { OCC_CI_RUNTIME_ARTIFACT_RUN_ID: "456" },
      { OCC_CI_RUNTIME_ARTIFACT_ATTEMPT: "2" },
    ]) {
      assert.equal(run(gate, { ...artifact, ...change }), 1);
    }
  }
  for (const local of [true, false]) {
    const env = {
      ...request,
      SCENARIO: local ? "bootstrap/k3d" : "bootstrap/k8s",
      TARGET: local ? "local-k3d" : "standalone-k3s",
      K3D: local ? "success" : "skipped",
      K8S: local ? "skipped" : "success",
      LOCAL_CLEANUP: local ? "success" : "skipped",
      CLUSTER_CLEANUP: local ? "skipped" : "success",
      REGISTRY: "success",
    };
    assert.equal(run(selection, env), 0);
    for (const change of [
      { TARGET: local ? "standalone-k3s" : "local-k3d" },
      { SCENARIO: "bootstrap" },
      { GITHUB_REF_PROTECTED: "false" },
      { GITHUB_EVENT_NAME: "push" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { GITHUB_REPOSITORY: "a/fork" },
    ]) {
      assert.equal(run(selection, { ...env, ...change }), 1);
    }
    // A green step without a cluster receipt cannot qualify a bootstrap.
    assert.notEqual(run(result, env), 0);
    const receipt = local ? "oce-quickstart-cluster-uid" : "oce-k8s-uids";
    const ids = Array.from({ length: local ? 1 : 3 }, () => randomUUID());
    await writeFile(join(directory, receipt), ids.join("\n") + "\n");
    assert.equal(run(result, env), 0);
    for (const outcome of ["cancelled", "failure", "skipped"]) {
      const key = local ? "k3d" : "k8s";
      const cleanup = steps.find(
        (step) => step.id === (local ? "local_cleanup" : "cluster_cleanup"),
      );
      const context = { always: () => true, steps: { [key]: { outcome } } };
      assert.equal(workflowCondition(present(cleanup).if, context), outcome !== "skipped");
      for (const field of [
        local ? "K3D" : "K8S",
        local ? "LOCAL_CLEANUP" : "CLUSTER_CLEANUP",
        "REGISTRY",
      ]) {
        assert.equal(run(result, { ...env, [field]: outcome }), 1);
      }
    }
  }
});

test("End2End limits the live First Agent journey to its approved target and fresh evidence", async (t) => {
  const { jobs, on } = await readWorkflow("end2end");
  const job = present(jobs["first-agent"]);
  const bootstrap = present(jobs.bootstrap);
  const select = present(jobs.select);
  const selection = text(present(select.steps)[0]?.run);
  const reviewStep = present(present(select.steps).find((step) => step.id === "review"));
  const selectedScenario = record(select.outputs).scenario;
  const journeyScenario = record(job.env).OCC_TEST_FIRST_AGENT_SCENARIO;
  const api = { scenario: "first-agent/api", label: { name: "e2e-first-agent-api" } };
  const browser = { scenario: "first-agent/console", label: { name: "e2e-first-agent-console" } };
  const scenarios = [api, browser];
  const steps = present(job.steps);
  const directory = await temporaryDirectory(t, "first-agent-evidence-");
  const request = {
    ...mainRun,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REF_PROTECTED: "true",
    GITHUB_SHA: "a".repeat(40),
    GITHUB_WORKFLOW_SHA: "a".repeat(40),
    SCENARIO: api.scenario,
    OCC_TEST_FIRST_AGENT_SCENARIO: api.scenario,
    TARGET: "local-k3d",
    RUNNER_TEMP: directory,
    GITHUB_STEP_SUMMARY: join(directory, "summary"),
    JOURNEY: "success",
    CLEANUP: "success",
    REGISTRY: "success",
  };
  function run(program: string, change: NodeJS.ProcessEnv = {}) {
    const child = spawnSync("bash", ["-c", program], {
      cwd: repositoryRoot,
      env: { PATH: process.env.PATH, ...request, ...change },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(child.error);
    return child.status;
  }
  const selected = (scenario: string) => ({
    select: { result: "success", outputs: { scenario } },
    "runtime-artifact": { result: "success" },
  });
  const context = {
    inputs: { scenario: request.SCENARIO, target: request.TARGET },
    github: { run_attempt: "1", event_name: "workflow_dispatch" },
    needs: selected(request.SCENARIO),
  };
  const inputs = record(record(record(on).workflow_dispatch).inputs);
  for (const { scenario } of scenarios) {
    assert.ok(array(record(inputs.scenario).options).includes(scenario));
    assert.equal(run(selection, { SCENARIO: scenario }), 0);
    assert.notEqual(run(selection, { SCENARIO: scenario, TARGET: "standalone-k3s" }), 0);
    const dispatch = {
      ...context,
      inputs: { scenario, target: request.TARGET },
      needs: selected(scenario),
    };
    assert.equal(workflowCondition(selectedScenario, dispatch), scenario);
    assert.equal(workflowCondition(job.if, dispatch), true);
    assert.equal(workflowCondition(job.environment, dispatch), "integration-main");
    assert.equal(workflowCondition(journeyScenario, dispatch), scenario);
    assert.equal(workflowCondition(bootstrap.if, dispatch), false);
    assert.equal(
      workflowCondition(job.if, { ...dispatch, github: { ...context.github, run_attempt: "2" } }),
      false,
    );
  }
  for (const [scenario, target] of [
    ["bootstrap/k3d", "local-k3d"],
    ["bootstrap/k8s", "standalone-k3s"],
  ] as const) {
    const other = { ...context, inputs: { scenario, target }, needs: selected(scenario) };
    assert.equal(workflowCondition(job.if, other), false);
    assert.equal(workflowCondition(bootstrap.if, other), true);
  }
  for (const change of [
    { SCENARIO: "first-agent/other" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REF_PROTECTED: "false" },
  ]) {
    assert.notEqual(run(selection, change), 0);
  }
  // A concurrent Socket Mode client could consume a mention for another installation.
  const full = await readWorkflow("ci");
  assert.deepEqual(job.needs, ["select", "runtime-artifact"]);
  assert.deepEqual(job.concurrency, present(full.jobs.slack).concurrency);
  assert.deepEqual(job.concurrency, {
    group: "full-integration-slack-live",
    "cancel-in-progress": false,
    queue: "max",
  });
  const accounts = present(steps.find((step) => step.id === "accounts"));
  const cleanup = present(steps.find((step) => step.id === "cleanup"));
  const journey = present(steps.find((step) => step.id === "journey"));
  // A label requests only this journey. A push, fork or unrelated label cannot request a build.
  const { github, runEnv, reader, current, rejected } = prApprovalFixture(api.label.name);
  const event = github.event;
  const pr = event.pull_request;
  const labeled = { github, needs: context.needs };
  assert.equal(
    workflowCondition(select.if, {
      github: { ...github, event: { ...event, label: { name: "full-qa" } } },
    }),
    false,
  );
  const build = present(jobs["runtime-artifact"]);
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const needs = { select: { result: "success" }, approval: { result } };
    assert.equal(workflowCondition(build.if, { ...context, needs }), result === "success");
    assert.equal(workflowCondition(build.if, { ...labeled, needs }), result === "skipped");
    assert.equal(
      workflowCondition(job.if, {
        ...labeled,
        needs: { ...labeled.needs, "runtime-artifact": { result } },
      }),
      result === "success",
    );
  }
  assert.equal(
    workflowCondition(build.if, {
      ...labeled,
      needs: { select: { result: "skipped" }, approval: { result: "skipped" } },
    }),
    false,
  );

  for (const step of [accounts, journey, cleanup]) {
    const scope = step === accounts ? "secrets" : "vars";
    for (const expression of Object.values(record(step.env))) {
      assertPrCredential(expression, scope, context, labeled);
    }
  }
  const verify = (
    override: Record<string, unknown>,
    scenario = request.SCENARIO,
    trigger = event,
  ) =>
    verifyPrRequest(
      { ...runEnv, OCC_TEST_FIRST_AGENT_SCENARIO: scenario },
      trigger,
      reader(override),
    );
  // Only the label added in this event selects the journey, even if both are present.
  const both = { "/pulls/42": { ...current, labels: [api.label, browser.label] } };
  for (const { scenario, label } of scenarios) {
    const trigger = { ...event, label };
    const prContext = { github: { ...github, event: trigger }, needs: selected(scenario) };
    assert.equal(workflowCondition(select.if, prContext), true);
    for (const change of [
      { event_name: "push" },
      { run_attempt: "2" },
      { event: { ...trigger, pull_request: { ...pr, draft: true } } },
      { event: { ...trigger, pull_request: { ...pr, head: { repo: { full_name: "fork/oce" } } } } },
    ]) {
      assert.equal(
        workflowCondition(select.if, { github: { ...prContext.github, ...change } }),
        false,
      );
    }
    assert.equal(workflowCondition(present(jobs.approve).if, prContext), false);
    assert.equal(workflowCondition(job.environment, prContext), "integration-end2end-pr");
    assert.equal(workflowCondition(reviewStep.if, prContext), true);
    const output = join(directory, label.name);
    assert.equal(
      run(text(reviewStep.run), {
        ...runEnv,
        LABEL: text(workflowCondition(record(reviewStep.env).LABEL, prContext)),
        PR_NUMBER: String(pr.number),
        HEAD_SHA: pr.head.sha,
        GITHUB_OUTPUT: output,
      }),
      0,
    );
    assert.equal(await readFile(output, "utf8"), `scenario=${scenario}\n`);
    assert.equal(
      workflowCondition(selectedScenario, {
        ...prContext,
        steps: { review: { outputs: { scenario } } },
      }),
      scenario,
    );
    assert.equal(workflowCondition(job.if, prContext), true);
    assert.equal(workflowCondition(journeyScenario, prContext), scenario);
    assert.equal(workflowCondition(bootstrap.if, prContext), false);
    await verify({ "/pulls/42": { ...current, labels: [label] } }, scenario, trigger);
    await verify(both, scenario, trigger);
    const other = scenario === api.scenario ? browser : api;
    await assert.rejects(verify(both, other.scenario, trigger), /Apply the First Agent label/);
    await assert.rejects(
      verify({ "/pulls/42": { ...current, labels: [other.label] } }, scenario, trigger),
      /labeled PR changed/,
    );
  }
  for (const override of rejected) {
    await assert.rejects(
      verify(override),
      /merge parents|administrator bypass|Manual integration|must allow only|labeled PR changed/,
    );
  }
  assert.equal(run(text(accounts.run)), 1, "missing credentials must stop setup");
  for (const outcome of ["success", "failure", "cancelled", "skipped"]) {
    assert.equal(
      workflowCondition(cleanup.if, { always: () => true, steps: { accounts: { outcome } } }),
      outcome !== "skipped",
    );
  }
  const env = join(directory, "env");
  const staged = {
    GITHUB_ENV: env,
    CODEX_PAT: "codex",
    SLACK_APP_TOKEN: "app",
    SLACK_BOT_TOKEN: "bot",
    SLACK_SENDER_TOKEN: "sender",
    REPOSITORY_APP_KEY: "key",
  };
  assert.equal(run(text(accounts.run), staged), 0);
  const root = join(directory, "first-agent-api-" + request.GITHUB_RUN_ID);
  const owned = { OCC_TEST_FIRST_AGENT_DIRECTORY: root };
  for (const file of ["codex", "slack-app", "slack-bot", "slack-sender", "github"]) {
    assert.equal((await stat(join(root, "private", file))).mode & 0o777, 0o600);
  }
  // Both real entry points must stop before dev up without a confirmed permission profile.
  for (const { scenario, label } of scenarios) {
    const summary = join(directory, label.name + "-summary");
    assert.notEqual(
      run(text(journey.run), {
        ...owned,
        GITHUB_STEP_SUMMARY: summary,
        OCC_TEST_FIRST_AGENT_SCENARIO: scenario,
        OCC_TEST_QA_CODEX_MODEL: "test-model",
        OCC_KUBERNETES_RUNTIME_IMAGE: "runtime@sha256:" + "c".repeat(64),
        OCC_DEVELOPMENT_CONTROLLER_IMAGE: "controller@sha256:" + "d".repeat(64),
        OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES: "0",
      }),
      0,
    );
    assert.match(await readFile(summary, "utf8"), /check accounts and read-only fixtures/);
  }
  await assert.rejects(stat(join(root, "kubernetes-ownership.json")), { code: "ENOENT" });
  assert.equal(run(text(cleanup.run), owned), 0);
  await assert.rejects(stat(root), { code: "ENOENT" });
  // A pending send after interruption requires recovery. Unverified ownership
  // must fail cleanup without disclosing or retaining the account files.
  assert.equal(run(text(accounts.run), staged), 0);
  await writeFile(join(root, "private", "OCC-SLACK-" + randomUUID()), "{}");
  assert.notEqual(run(text(cleanup.run), owned), 0);
  await assert.rejects(stat(root), { code: "ENOENT" });
  // These are inputs for the workflow's result verifier, never live provider proof.
  const result = text(steps.at(-1)?.run);
  assert.notEqual(run(result), 0);
  const id = () => randomUUID().replaceAll("-", "").slice(0, 24);
  const valid = {
    scenario: request.SCENARIO,
    target: request.TARGET,
    sha: request.GITHUB_SHA,
    run: request.GITHUB_RUN_ID,
    attempt: "1",
    installation: id(),
    namespace: id(),
    agent: id(),
    revisions: [id(), id(), id(), id()],
    slack: [id(), id()],
    github: [id(), id()],
    linear: [id(), id()],
    onboarding: id(),
  };
  const receipt = join(directory, "first-agent-api-result.json");
  const write = (patch: Record<string, unknown>) =>
    writeFile(receipt, JSON.stringify({ ...valid, recall: valid.onboarding, ...patch }));
  for (const bad of [
    { sha: "e".repeat(40) },
    { run: "456" },
    { attempt: "2" },
    { scenario: "bootstrap/k3d" },
    { target: "standalone-k3s" },
    { agent: "raw private data" },
    { recall: id() },
    { revisions: valid.revisions.slice(1) },
    { github: [valid.github[0], valid.github[0]] },
    { linear: [] },
    { slack: [id()] },
  ]) {
    await write(bad);
    assert.notEqual(run(result), 0);
  }
  const checkResult = (scenario: string) => {
    const selectedRun = { OCC_TEST_FIRST_AGENT_SCENARIO: scenario };
    assert.equal(run(result, selectedRun), 0);
    for (const step of ["JOURNEY", "CLEANUP", "REGISTRY"]) {
      assert.notEqual(run(result, { ...selectedRun, [step]: "failure" }), 0);
    }
  };
  await write({});
  checkResult(api.scenario);
  assert.notEqual(run(result, { OCC_TEST_FIRST_AGENT_SCENARIO: "" }), 0);
  const consoleRun = { OCC_TEST_FIRST_AGENT_SCENARIO: browser.scenario };
  assert.notEqual(run(result, consoleRun), 0);
  const consoleProof = ["agent", "slack", "github", "linear"];
  await write({ consoleProof });
  assert.notEqual(run(result), 0);
  // A Console journey must save each UI change in order before the provider checks count.
  for (const proof of [
    undefined,
    consoleProof.slice(1),
    [...consoleProof].reverse(),
    ["raw private data"],
  ]) {
    await write({ scenario: browser.scenario, consoleProof: proof });
    assert.notEqual(run(result, consoleRun), 0);
  }
  await write({ scenario: browser.scenario, consoleProof });
  checkResult(browser.scenario);
  assert.notEqual(run(result), 0);
  // Only the complete Console receipt above may report the saved views.
  const summary = await readFile(request.GITHUB_STEP_SUMMARY, "utf8");
  assert.equal(summary.match(/Reopened in Console/g)?.length, 1);
  assert.doesNotMatch(summary, /raw private data/);
});

const privateGit = "skipper-prepared-git-installed";

function assertSkipperAdmission(workflow: Workflow, end2end: Workflow) {
  const caller = present(workflow.jobs[privateGit]);
  const job = present(end2end.jobs[privateGit]);
  assert.equal(caller.uses, "./.github/workflows/end2end.yml");
  assert.deepEqual(caller.permissions, callPermissions);
  assert.equal(record(caller.with).request, "full-integ");
  assert.equal(caller.secrets, undefined);
  assert.deepEqual(Object.keys(record(end2end.on)).sort(), [
    "pull_request",
    "workflow_call",
    "workflow_dispatch",
  ]);
  const call = record(record(end2end.on).workflow_call);
  assert.equal(call.secrets, undefined);
  const { patch_base, ...required } = record(call.inputs);
  assert.equal(record(patch_base).default, "");
  assert.deepEqual(Object.keys(required).sort(), ["lane", "request", "source_sha"]);
  for (const input of Object.values(required)) {
    assert.equal(record(input).type, "string");
    assert.equal(record(input).required, true);
  }
  const select = present(end2end.jobs.select);
  const preflight = present(workflow.jobs.preflight);
  const checkout = present(present(job.steps)[1]);
  assert.equal(checkout.uses, "./.github/actions/select-integration-source");

  // A PR runs the same installed journey against its reviewed merge only.
  const { github: pr } = prApprovalFixture();
  const rehearsal = { github: pr, inputs: fullInputs };
  assert.equal(workflowCondition(job.if, rehearsal), true);
  assert.equal(workflowCondition(select.if, rehearsal), false);
  assert.equal(workflowCondition(checkout.if, rehearsal), false);
  for (const change of [
    { inputs: { ...fullInputs, request: "advisory" } },
    { inputs: { ...fullInputs, lane: privateGit } },
    { inputs: { ...fullInputs, source_sha: pr.event.pull_request.base.sha } },
    { inputs: { ...fullInputs, patch_base: pr.event.pull_request.base.sha } },
    { github: { ...pr, run_attempt: "2" } },
    { github: { ...pr, workflow_ref: pr.workflow_ref.replace("qa-advisory", "end2end") } },
    { github: { ...pr, workflow_ref: pr.workflow_ref.replace("qa-advisory", "full-integration") } },
    { github: { ...pr, event: { ...pr.event, label: { name: "full-qa" } } } },
  ]) {
    assert.equal(workflowCondition(job.if, { ...rehearsal, ...change }), false);
  }

  // Reusable workflows see the original event. Only an approved release can
  // switch from the workflow commit to the verified release source.
  const workflowRef = (name: string) =>
    `${mainRun.GITHUB_REPOSITORY}/.github/workflows/${name}.yml@${mainRun.GITHUB_REF}`;
  const ancestor = "b".repeat(40);
  for (const [name, event_name, lane, selected] of [
    ["qa-advisory", "schedule", "all", true],
    ["qa-advisory", "workflow_dispatch", privateGit, true],
    ["qa-advisory", "workflow_dispatch", "all", true],
    ["qa-advisory", "workflow_dispatch", "dev-up-k3d", false],
    ["release-oce", "workflow_dispatch", "all", true],
  ] as const) {
    const release = name === "release-oce";
    const source_sha = release ? ancestor : "";
    const dispatchInputs = release ? { source_sha, images_only: "false" } : { lane };
    const github = {
      ...fullRequest(event_name, lane),
      workflow: release ? "Release OCE" : mainRun.GITHUB_WORKFLOW,
      event: event_name === "schedule" ? { schedule: fullSchedule } : { inputs: dispatchInputs },
      workflow_ref: workflowRef(name),
    };
    const context = {
      github,
      inputs: { ...fullInputs, lane: event_name === "schedule" ? "" : lane, source_sha },
      needs: { preflight: { result: "success", outputs: { selected_lane: lane } } },
    };
    assert.equal(workflowCondition(caller.if, context), selected);
    assert.equal(workflowCondition(preflight.if, context), true);
    const inputs = {
      request: record(caller.with).request,
      lane: workflowCondition(record(caller.with).lane, context),
      source_sha: workflowCondition(record(caller.with).source_sha, context),
      patch_base: workflowCondition(record(caller.with).patch_base, context),
    };
    assert.deepEqual(inputs, { ...fullInputs, lane, source_sha });
    const nested = { github, inputs };
    assert.equal(workflowCondition(job.if, nested), selected);
    assert.equal(workflowCondition(select.if, nested), false);
    if (!selected) {
      continue;
    }
    assert.equal(workflowCondition(checkout.if, nested), release);
    if (event_name === "schedule") {
      const wrongSchedule = { ...github, event: { schedule: qualitySchedule } };
      assert.equal(workflowCondition(job.if, { github: wrongSchedule, inputs }), false);
    }
    if (release) {
      assert.equal(workflowCondition(record(checkout.with)["source-sha"], nested), ancestor);
      // The workflow receives the original dispatch SHA. Test the version commit
      // while preserving its approved parent for the checkout verifier.
      const patch = {
        ...context,
        inputs: { ...context.inputs, source_sha: "c".repeat(40), patch_base: github.sha },
      };
      assert.equal(workflowCondition(record(workflow.env).RELEASE_PATCH_BASE, patch), github.sha);
      const patchInputs = {
        ...inputs,
        source_sha: workflowCondition(record(caller.with).source_sha, patch),
        patch_base: workflowCondition(record(caller.with).patch_base, patch),
      };
      const bump = {
        ...dispatchInputs,
        source_sha: github.sha,
        bump_patch: "true",
        publish: "true",
      };
      const patched = { github: { ...github, event: { inputs: bump } }, inputs: patchInputs };
      assert.equal(workflowCondition(preflight.if, patched), true);
      assert.equal(workflowCondition(job.if, patched), true);
      assert.equal(
        workflowCondition(record(checkout.with)["source-sha"], patched),
        patch.inputs.source_sha,
      );
      assert.equal(
        workflowCondition(record(job.env).RELEASE_PATCH_BASE, patched),
        patch.inputs.patch_base,
      );
      const missingParent = { ...patched, inputs: { ...patchInputs, patch_base: "" } };
      assert.equal(workflowCondition(preflight.if, missingParent), false);
      assert.equal(workflowCondition(job.if, missingParent), false);
      const retry = {
        ...dispatchInputs,
        source_sha: patch.inputs.source_sha,
        publish: "true",
        recovery_run_id: "123",
      };
      const retryContext = { github: { ...github, event: { inputs: retry } }, inputs: patchInputs };
      assert.equal(workflowCondition(preflight.if, retryContext), true);
      assert.equal(workflowCondition(job.if, retryContext), true);
      // Image-only publication and partial publication recovery skip a fresh installation.
      for (const change of [{ images_only: "true" }, { recovery_run_id: "123" }]) {
        const event = { inputs: { ...dispatchInputs, ...change } };
        assert.equal(workflowCondition(job.if, { github: { ...github, event }, inputs }), false);
        assert.equal(
          workflowCondition(preflight.if, { github: { ...github, event }, inputs }),
          false,
        );
      }
    }
    // Neither a direct End2End request nor a different source can reuse the approval.
    for (const change of [
      { workflow_ref: workflowRef("end2end") },
      { workflow_ref: workflowRef("full-integration") },
      { event_name: "pull_request" },
      { run_attempt: "2" },
    ]) {
      assert.equal(workflowCondition(job.if, { inputs, github: { ...github, ...change } }), false);
      assert.equal(
        workflowCondition(preflight.if, { ...context, github: { ...github, ...change } }),
        false,
      );
    }
    assert.equal(
      workflowCondition(preflight.if, {
        ...context,
        github: { ...github, workflow: "Full Integration" },
      }),
      false,
    );
    assert.equal(
      workflowCondition(job.if, { github, inputs: { ...inputs, source_sha: "c".repeat(40) } }),
      false,
    );
  }
}

test("manual dev-up workflow prepares the complete lane and aggregates its exact source", async (t) => {
  const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
  const dispatcher = await readWorkflow("qa-advisory");
  const workflow = await readWorkflow("ci");
  const actionSteps = await readLaneAction();
  const finalCleanup = actionSteps.find((step) => step.id === "cleanup-lane");
  assert.equal(present(finalCleanup).if, "always()");
  assert.equal(
    present(finalCleanup).run,
    'node scripts/ci/cleanup.ts --state "$RUNNER_TEMP/state/${{ inputs.lane }}.json" --results "$RUNNER_TEMP/results/${{ inputs.lane }}.json"',
  );
  const triggers = record(dispatcher.on);
  const dispatchInputs = record(record(triggers.workflow_dispatch).inputs);
  const laneOptions = array(record(dispatchInputs.lane).options);
  assert.deepEqual(laneOptions, ["advisory", ...fullIntegrationLanes]);
  assert.equal(record(dispatchInputs.lane).default, "advisory");
  const groups = taggedGroups(jsonRecord(await read("scripts/ci/test-suites.json")));
  assert.ok(laneOptions.includes("dev-up-k3d"));
  assert.equal(dispatchInputs.source_ref, undefined);
  for (const selected of [
    ...Object.values(dispatcher.jobs),
    ...fullExecutionJobs(workflow).map(([, job]) => job),
  ]) {
    for (const step of selected.steps ?? []) {
      if (typeof step.uses === "string" && step.uses.startsWith("actions/checkout@")) {
        assert.equal(record(step.with).ref, "${{ github.sha }}");
        assert.equal(record(step.with)["persist-credentials"], false);
      }
    }
  }
  // A pending manual approval cannot occupy the automatic queue or replace another
  // pending approval, even if both dispatchers select the same lane.
  const queue = (eventName: string, runId: string) =>
    workflowCondition(record(present(dispatcher.jobs.execute).concurrency).group, {
      github: { event_name: eventName, run_id: runId },
      format: (template: string, value: string) => template.replace("{0}", value),
    });
  assert.equal(record(present(dispatcher.jobs.execute).concurrency)["cancel-in-progress"], false);
  const automaticQueue = queue("schedule", "100");
  const manualQueue = queue("workflow_dispatch", "101");
  assert.equal(automaticQueue, queue("schedule", "102"));
  assert.notEqual(automaticQueue, manualQueue);
  assert.notEqual(manualQueue, queue("workflow_dispatch", "103"));

  // Both event types acquire the same resource lock only after authorization.
  const end2end = await readWorkflow("end2end");
  const gitCall = present(workflow.jobs[privateGit]);
  const gitJob = present(end2end.jobs[privateGit]);
  const queuedLanes = ["slack", "dev-up-k3d", privateGit];
  assert.equal(record(present(dispatcher.jobs.execute).concurrency).queue, undefined);
  // Skipper acquires its lock once, inside End2End. Queuing the caller too can deadlock.
  assert.equal(gitCall.concurrency, undefined);
  assert.equal(end2end.concurrency, undefined);
  const jobsWithQueue = [...Object.entries(workflow.jobs), ...Object.entries(end2end.jobs)]
    .filter(([, job]) => optionalField(job.concurrency, "queue") !== undefined)
    .map(([lane]) => lane);
  assert.deepEqual(
    jobsWithQueue.sort(),
    ["preflight", "qa-matrix", "first-agent", ...queuedLanes].sort(),
  );
  const resourceQueues = new Set<string>();
  for (const lane of queuedLanes) {
    const caller = present(workflow.jobs[lane]);
    assert.equal(caller.needs, "preflight");
    const job = lane === privateGit ? gitJob : caller;
    assert.equal(record(job.concurrency)["cancel-in-progress"], false);
    assert.equal(record(job.concurrency).queue, "max");
    const group = text(record(job.concurrency).group);
    assert.ok(group.startsWith("full-integration-"));
    if (lane === "slack") {
      assert.doesNotMatch(group, /\$\{/);
    } else {
      assert.equal(group, ["full-integration", lane, "${{ github.ref }}"].join("-"));
    }
    assert.ok(!resourceQueues.has(group));
    resourceQueues.add(group);
  }
  // Exercise the hosted workflow input through the same selector that determines
  // which credentials to materialize and which real installation cells run.
  const qaJob = present(workflow.jobs["qa-matrix"]);
  const qaManifest = jsonRecord(await read("scripts/ci/test-suites/qa-matrix.json"));
  const qaRunnerEnv = Object.fromEntries(
    Object.entries(record(qaJob.env))
      .filter(([name]) => array(qaManifest.optionalEnv).includes(name))
      .map(([name, value]) => [name, text(value)]),
  );
  const qaSelection = selectQaMatrix(qaRunnerEnv);
  assert.equal(qaSelection.scope, "partial:selected");
  assert.deepEqual(qaSelection.installations, ["compose", "kubernetes"]);
  assert.deepEqual(
    qaSelection.cells.map(({ cell, scenarios }) => ({ cell, scenarios })),
    [
      { cell: "compose/OpenClaw", scenarios: ["http-chat", "model-ui", "console-secrets"] },
      { cell: "compose/Codex", scenarios: ["http-chat", "console-secrets", "agent-audit"] },
      { cell: "kubernetes/OpenClaw", scenarios: ["http-chat", "model-ui", "console-secrets"] },
      // Teams credential refusal needs no Microsoft secret and runs only on Kubernetes.
      {
        cell: "kubernetes/Codex",
        scenarios: ["http-chat", "console-secrets", "teams", "gateway-startup-credentials"],
      },
    ],
  );
  assert.equal(qaSelection.exclusions.length, 2);
  assert.deepEqual(qaSelection.requiredEnv, [
    "OCC_TEST_QA_OPENAI_KEY_FILE",
    "OCC_TEST_QA_CODEX_TOKEN_FILE",
  ]);
  assert.deepEqual(
    Object.keys(
      record(
        present(
          present(qaJob.steps).find(({ name }) => name === "Materialize selected QA credentials"),
        ).env,
      ),
    ).sort(),
    ["CODEX_ACCESS_TOKEN", "OPENAI_API_KEY"],
  );
  assert.doesNotMatch(
    JSON.stringify([workflow.env, qaJob.env, ...present(qaJob.steps).map(({ env }) => env)]),
    /slack/i,
  );
  const job = present(workflow.jobs["dev-up-k3d"]);
  assert.equal(job.environment, undefined);
  assert.deepEqual(job.env, {
    NODE_BASE_IMAGE: "${{ vars.CONTAINER_NODE_BASE_IMAGE }}",
  });
  assert.equal(job.needs, "preflight");
  assert.equal(job["runs-on"], "ubuntu-22.04");
  for (const lane of ["dev-up-k3d", "all", "k3d-model"]) {
    assert.equal(
      workflowCondition(job.if, {
        github: {
          repository: mainRun.GITHUB_REPOSITORY,
          ref: mainRun.GITHUB_REF,
          ref_type: "branch",
          run_attempt: "1",
          event_name: "workflow_dispatch",
        },
        needs: {
          preflight: {
            result: "success",
            outputs: { selected_lane: lane, ...selectedJobOutputs(lane) },
          },
        },
      }),
      lane === "dev-up-k3d" || lane === "all",
    );
  }
  const checkout = record(present(present(job.steps)[0]).with);
  assert.equal(checkout.ref, "${{ github.sha }}");
  assert.equal(checkout["persist-credentials"], false);
  const run = present(job.steps).find(({ uses }) => uses === "./.github/actions/run-ci-lane");
  assert.equal(record(present(run).with).lane, "dev-up-k3d");
  assert.equal(record(present(run).with).profile, "full");
  assert.equal(record(present(run).with)["artifact-prefix"], "full-results");
  assert.ok(present(workflow.jobs["full-aggregate"]).needs?.includes("dev-up-k3d"));
  assert.equal(array(groups.ci).includes("dev-up-k3d"), false);
  const keycloakK3dJob = present(workflow.jobs["keycloak-oidc-k3d"]);
  assert.equal(keycloakK3dJob.environment, undefined);
  assert.equal(keycloakK3dJob.needs, "preflight");
  assert.equal(keycloakK3dJob["runs-on"], "blacksmith-4vcpu-ubuntu-2404");
  const baseJobContext = {
    cancelled: () => false,
    github: {
      repository: "openclaw/openclaw-enterprise",
      ref: "refs/heads/main",
      ref_type: "branch",
      run_attempt: "1",
      event_name: "workflow_dispatch",
    },
  };
  assert.equal(
    workflowCondition(present(keycloakK3dJob.if), {
      ...baseJobContext,
      needs: {
        preflight: {
          result: "success",
          outputs: { selected_lane: "all", has_keycloak_oidc_k3d: "true" },
        },
      },
    }),
    true,
    "keycloak-oidc-k3d must run for lane=all when tested source registers the lane",
  );
  assert.equal(
    workflowCondition(present(keycloakK3dJob.if), {
      ...baseJobContext,
      needs: {
        preflight: {
          result: "success",
          outputs: { selected_lane: "all", has_keycloak_oidc_k3d: "false" },
        },
      },
    }),
    false,
    "keycloak-oidc-k3d must skip for lane=all on historical source_sha lacking the lane",
  );
  const jobStateDir = await temporaryDirectory(t, "keycloak-k3d-historical-");
  const jobStateSource = jobStateProgram(
    await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
  );
  for (const [lane, expectedPresent] of [
    ["all", false],
    ["keycloak-oidc-k3d", true],
  ] as const) {
    const result = spawnSync(process.execPath, ["--input-type=commonjs"], {
      input: jobStateSource,
      encoding: "utf8",
      env: {
        RUNNER_TEMP: jobStateDir,
        SELECTED_LANE: lane,
        NEEDS_JSON: JSON.stringify({
          preflight: {
            result: "success",
            outputs: selectedJobOutputs(lane, lane === "all"),
          },
          "keycloak-oidc-k3d": { result: "skipped" },
          "full-runtime-artifact": { result: "failure" },
          "full-runtime-image-fixture": { result: "cancelled" },
          "full-openshell": { result: "skipped" },
        }),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    const recorded = jsonRecord(await readFile(join(jobStateDir, "needs.json"), "utf8"));
    assert.equal("keycloak-oidc-k3d" in recorded, expectedPresent, `lane=${lane}`);
    if (lane === "all") {
      // Historical recovery must retain producer failures and the original two
      // OpenShell partitions, even after the executor's job IDs changed.
      assert.deepEqual(recorded["runtime-artifact"], { result: "failure" });
      assert.deepEqual(recorded["runtime-image-fixture"], { result: "cancelled" });
      assert.deepEqual(recorded.openshell, {
        result: "skipped",
        lanes: ["openshell-policy", "openshell-installers"],
      });
    } else {
      assert.deepEqual(Object.keys(recorded), ["preflight", "keycloak-oidc-k3d"]);
    }
  }
  assert.ok(laneOptions.includes("keycloak-oidc-k3d"));
  assert.ok(present(workflow.jobs["full-aggregate"]).needs?.includes("keycloak-oidc-k3d"));
  assert.equal(array(groups.ci).includes("keycloak-oidc-k3d"), false);
  const keycloakK3dRun = present(keycloakK3dJob.steps).find(
    ({ uses }) => uses === "./.github/actions/run-ci-lane",
  );
  assert.equal(record(present(keycloakK3dRun).with).lane, "keycloak-oidc-k3d");
  assert.equal(record(present(keycloakK3dRun).with).profile, "k3d");
  assert.equal(record(present(keycloakK3dRun).with)["artifact-prefix"], "full-results");
  for (const stepName of [
    "Install browser dependencies",
    "Install trusted browser certificate tooling",
    "Enable Kubernetes bridge packet filtering",
  ]) {
    const step = actionSteps.find((item) => item.name === stepName);
    assert.equal(
      workflowCondition(present(step).if, {
        inputs: { lane: "keycloak-oidc-k3d", profile: "k3d", "suite-view": "default" },
        startsWith: (value: string, prefix: string) => value.startsWith(prefix),
      }),
      true,
      `${stepName} must run for keycloak-oidc-k3d`,
    );
  }
  for (const lane of laneOptions) {
    if (lane !== "all" && lane !== "advisory") {
      assert.ok(array(groups.full).includes(lane), `all must require ${lane} results`);
    }
  }
  assertSkipperAdmission(workflow, end2end);
  assert.equal(gitJob.environment, undefined);
  assert.deepEqual(gitJob.permissions, { contents: "read" });
  assert.equal(gitJob.needs, undefined);
  assert.equal(gitJob["runs-on"], "ubuntu-22.04");
  const gitCheckout = record(present(present(gitJob.steps)[0]).with);
  assert.equal(gitCheckout.ref, "${{ github.sha }}");
  assert.equal(gitCheckout["persist-credentials"], false);
  assert.doesNotMatch(JSON.stringify(gitJob), /secrets\.|diagnostics\//);
  const uploads = present(gitJob.steps).filter(
    ({ uses }) => typeof uses === "string" && uses.startsWith("actions/upload-artifact@"),
  );
  const receipt = uploads.find(
    (step) => optionalField(step.with, "name") === "full-results-" + privateGit,
  );
  assert.equal(
    record(present(receipt).with).path,
    "${{ runner.temp }}/results/" + privateGit + ".json",
  );
  assert.equal(
    present(receipt).if,
    undefined,
    "publish the receipt only after successful fixture cleanup",
  );
  const failure = uploads.find(
    (step) =>
      optionalField(step.with, "name") ===
      "attempt-${{ github.run_attempt }}-full-failure-" + privateGit,
  );
  assert.equal(
    record(present(failure).with).path,
    "${{ runner.temp }}/skipper-installed-failure.json",
  );
  assert.equal(record(present(failure).with)["if-no-files-found"], "error");
  const proof = present(gitJob.steps).find((step) => step.id === "installed-skipper-proof");
  assert.ok(
    text(present(proof).run).includes(
      "node scripts/qualification/skipper-private-git-fixture.mjs --team-review -- node scripts/ci/skipper-prepared-git-installed.mjs",
    ),
  );
  const recordFailure = present(gitJob.steps).find(
    (step) => step.id === "installed-skipper-failure",
  );
  // Failure evidence stays separate from success aggregation and is withheld on cancellation.
  for (const [proofOutcome, recorderOutcome] of [
    ["failure", "success"],
    ["failure", "failure"],
    ["success", "skipped"],
    ["skipped", "skipped"],
  ]) {
    for (const cancelled of [false, true]) {
      const steps: Record<string, { outcome: string | undefined }> = {
        "installed-skipper-proof": { outcome: proofOutcome },
      };
      const context = { cancelled: () => cancelled, steps };
      assert.equal(
        workflowCondition(present(recordFailure).if, context),
        !cancelled && proofOutcome === "failure",
      );
      context.steps["installed-skipper-failure"] = { outcome: recorderOutcome };
      assert.equal(
        workflowCondition(present(failure).if, context),
        !cancelled && recorderOutcome === "success",
      );
    }
  }
  assert.ok(present(workflow.jobs["full-aggregate"]).needs?.includes(privateGit));
  assert.equal(qaJob.needs, "preflight");
  const qaQueue = record(qaJob.concurrency);
  const slackGroup = record(present(workflow.jobs.slack).concurrency).group;
  assert.equal(qaQueue.queue, "max");
  assert.equal(qaQueue["cancel-in-progress"], false);
  const qaGroup = (sourceSha: string, runId: string) =>
    text(
      workflowCondition(qaQueue.group, {
        github: { run_id: runId },
        inputs: { source_sha: sourceSha },
        format: (template: string, value: string) => template.replace("{0}", value),
      }),
    );
  // Ordinary QA can overlap Slack and other QA runs. A selected ancestor can use Slack.
  assert.notEqual(qaGroup("", "104"), slackGroup);
  assert.notEqual(qaGroup("", "105"), qaGroup("", "104"));
  assert.equal(qaGroup("a".repeat(40), "106"), slackGroup);
  assert.equal(qaGroup("b".repeat(40), "107"), slackGroup);

  const aggregateNeeds = array(present(workflow.jobs["full-aggregate"]).needs);
  for (const lane of ["qa-matrix", "slack"]) {
    assert.ok(aggregateNeeds.includes(lane), `Full Integration Aggregate must wait for ${lane}`);
  }
  // QA can start with no Slack result. Preflight, selection, and cancellation still gate it.
  for (const lane of ["all", "qa-matrix", "docker-model"]) {
    for (const preflight of ["success", "failure"]) {
      for (const cancelled of [false, true]) {
        assert.equal(
          workflowCondition(qaJob.if, {
            github: {
              repository: mainRun.GITHUB_REPOSITORY,
              ref: mainRun.GITHUB_REF,
              ref_type: "branch",
              run_attempt: "1",
              event_name: "workflow_dispatch",
            },
            needs: { preflight: { result: preflight, outputs: { selected_lane: lane } } },
            cancelled: () => cancelled,
          }),
          !cancelled && preflight === "success" && ["all", "qa-matrix"].includes(lane),
          `${lane}: preflight ${preflight}, cancelled ${cancelled}`,
        );
      }
    }
  }
  const inputs = { lane: "dev-up-k3d", profile: record(present(run).with).profile };
  const directory = await temporaryDirectory(t, "manual-dev-up-image-mode-");
  const output = join(directory, "outputs");
  const mode = actionSteps.find(({ id }) => id === "image-mode");
  const imageSelection = spawnSync("bash", ["-c", text(present(mode).run)], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      CI_SELECTED_LANE: inputs.lane,
      CI_SELECTED_TEST_FILE: "",
      GITHUB_OUTPUT: output,
    },
  });
  assert.equal(imageSelection.status, 0, imageSelection.stderr);
  const firstAgent = /^first-agent=(true|false)$/m.exec(await readFile(output, "utf8"))?.[1];
  assert.ok(firstAgent, "the shipped image selection must publish its mode");
  const sourceBuild = /^source-build=(true|false)$/m.exec(await readFile(output, "utf8"))?.[1];
  assert.ok(sourceBuild);
  const evaluate = (expression: unknown): unknown =>
    runInNewContext(
      text(expression)
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        // GitHub property names may contain hyphens; JavaScript needs brackets.
        .replaceAll(
          "steps.image-mode.outputs.first-agent",
          'steps["image-mode"].outputs["first-agent"]',
        )
        .replaceAll(
          "steps.image-mode.outputs.source-build",
          'steps["image-mode"].outputs["source-build"]',
        ),
      {
        inputs,
        steps: {
          "image-mode": { outputs: { "first-agent": firstAgent, "source-build": sourceBuild } },
        },
        startsWith: (value: string, prefix: string) => value.startsWith(prefix),
      },
    );
  for (const name of [
    "Set up Go toolchain",
    "Build Go CLI for development installation proof",
    "Install browser dependencies",
    "Enable Kubernetes bridge packet filtering",
    // certutil imports the printed CA files into the Keycloak case's browser.
    "Install trusted browser certificate tooling",
  ]) {
    const step = actionSteps.find((step) => step.name === name);
    assert.equal(evaluate(present(step).if), true, `${name} must run for this lane`);
  }
  const timeout = Number(
    evaluate(
      record(present(actionSteps.find(({ name }) => name === "Run lane")).env)
        .CI_RUNNER_TEST_TIMEOUT_MS,
    ),
  );
  assert.ok(timeout >= 7_800_000, "six sequential cases need at least 130 minutes");
  assert.ok(
    Number(job["timeout-minutes"]) * 60_000 > timeout,
    "job must also allow setup and cleanup",
  );
  const secretStep = actionSteps.find(({ name }) => name === "Expose image cache credentials");
  assert.equal(evaluate(present(secretStep).if), true);
});
