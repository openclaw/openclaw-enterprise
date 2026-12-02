import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { validateFullIntegrationPreflight } from "../../scripts/ci/full-integration-preflight.ts";
import { selectQaMatrix } from "../helpers/qa-selection.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

import { mainRun } from "./full-integration-approval-fixture.ts";
import { array, jsonRecord, present, record, text } from "./full-integration-json-fixture.ts";
import {
  jobStateProgram,
  optionalField,
  parseWorkflow,
  readLaneAction,
  readWorkflow,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";
import { fullIntegrationReuseCase } from "./full-integration-workflow-reuse-cases.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

test("full integration workflow carries QA and installation outcomes into selected aggregation", async (t) => {
  const directory = await temporaryDirectory(t, "qa-aggregate-");
  const workflow = await readFile(
    new URL("../../.github/workflows/full-integration-execution.yml", import.meta.url),
    "utf8",
  );
  const source = jobStateProgram(workflow);
  for (const target of ["qa-matrix", "slack", "dev-up-k3d", "skipper-prepared-git-installed"]) {
    for (const lane of [target, "all"]) {
      for (const result of ["success", "failure", "cancelled", "skipped", "missing"]) {
        const needs: Record<string, { result: string }> = { preflight: { result: "success" } };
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
  "full integration plans fresh fallback and attributes only published reuse to successful needs",
  fullIntegrationReuseCase,
);

test("split dispatcher leaves skipped ticks outside the execution queue", async () => {
  const dispatcher = await readWorkflow("full-integration");
  // A workflow-level lock would let an ineligible tick replace pending full work
  // before the selector runs. Only the eligible reusable-workflow call may lock.
  assert.equal(dispatcher.concurrency, undefined);
  const execution = await readWorkflow("full-integration-execution");
  const execute = present(dispatcher.jobs.execute);
  assert.equal(execution.concurrency, undefined);
  assert.deepEqual(
    new Set(Object.keys(dispatcher.jobs)),
    new Set(["manual-approval", "preflight", "execute", "reject-selection"]),
  );
  assert.equal(present(dispatcher.jobs.preflight).concurrency, undefined);
  assert.equal(present(dispatcher.jobs["manual-approval"]).concurrency, undefined);
  assert.equal(execute.needs, "preflight");
  assert.equal(execute.uses, "./.github/workflows/full-integration-execution.yml");
  const trigger = record(execution.on);
  assert.deepEqual(Object.keys(trigger), ["workflow_call"]);
  assert.deepEqual(record(record(trigger.workflow_call).inputs).lane, {
    type: "string",
    default: "",
  });
  assert.equal(record(execute.with).lane, "${{ inputs.lane || '' }}");
  assert.equal(execute.secrets, "inherit");
  assert.deepEqual(execution.permissions, dispatcher.permissions);
  assert.deepEqual(execution.env, dispatcher.env);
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

  const github = {
    repository: mainRun.GITHUB_REPOSITORY,
    ref: mainRun.GITHUB_REF,
    ref_type: "branch",
    event_name: "schedule",
    run_attempt: "1",
  };
  for (const [file, workflow] of Object.entries({ dispatcher, execution })) {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      assert.ok(job.if, "every Full Integration job has an explicit selection condition");
      assert.equal(
        workflowCondition(job.if, {
          github,
          needs: {
            preflight: { result: "success", outputs: { selected_lane: "skip", run_all: "false" } },
            "manual-approval": { result: "skipped" },
            "runtime-artifact": { result: "skipped" },
            "gateway-image-selection": { result: "skipped", outputs: {} },
            slack: { result: "skipped" },
          },
          inputs: {},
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
        github: { ...github, event_name: eventName },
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
    github: { ...github, event_name: "workflow_dispatch" },
    inputs: { lane: "docs" },
    needs: { preflight: { result: "success", outputs: { selected_lane: "docs" } } },
  };
  assert.equal(workflowCondition(execute.if, manualDocs), false);
  assert.equal(workflowCondition(reject.if, manualDocs), true);
});

test("OpenShell waits for its protected-input warm export before source builds", async (t) => {
  const execution = await readWorkflow("full-integration-execution");
  const warmer = await readWorkflow("ci-image-cache");
  const inputs = present(execution.jobs["openshell-build-inputs"]);
  const producer = present(execution.jobs["openshell-image-cache"]);
  const consumer = present(execution.jobs.openshell);
  assert.equal(inputs.environment, "integration-main");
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
  const github = {
    repository: mainRun.GITHUB_REPOSITORY,
    ref: mainRun.GITHUB_REF,
    ref_type: "branch",
    run_attempt: "1",
    event_name: "workflow_dispatch",
    sha: "a".repeat(40),
  };
  for (const selection of ["all", "openshell", "gateway-routing", "skip"]) {
    const needs = {
      preflight: { result: "success", outputs: { selected_lane: selection } },
      "openshell-build-inputs": {
        result: "success",
        outputs: {
          "node-base-image": `docker.io/library/node:24-bookworm@sha256:${"a".repeat(64)}`,
        },
      },
      "openshell-image-cache": { result: "success", outputs: { "source-sha": github.sha } },
    };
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
      assert.equal(workflowCondition(job.if, { github, needs }), selected);
    }
    for (const result of ["failure", "cancelled", "skipped"]) {
      needs["openshell-image-cache"].result = result;
      assert.equal(workflowCondition(consumer.if, { github, needs }), false);
    }
    needs["openshell-image-cache"] = {
      result: "success",
      outputs: { "source-sha": "b".repeat(40) },
    };
    assert.equal(workflowCondition(consumer.if, { github, needs }), false);
    needs["openshell-build-inputs"].result = "failure";
    assert.equal(workflowCondition(producer.if, { github, needs }), false);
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

function assertLaneAdmission(workflow: Workflow, execution: Workflow) {
  const jobs = [...Object.entries(workflow.jobs), ...Object.entries(execution.jobs)].filter(
    ([name]) =>
      !["manual-approval", "preflight", "full-aggregate", "reject-selection"].includes(name),
  );
  assert.ok(jobs.length > 0);
  for (const [name, job] of jobs) {
    for (const event_name of ["schedule", "workflow_dispatch"]) {
      const github = {
        sha: "a".repeat(40),
        repository: mainRun.GITHUB_REPOSITORY,
        ref: mainRun.GITHUB_REF,
        ref_type: "branch",
        run_attempt: "1",
        event_name,
      };
      const needs = {
        preflight: {
          result: "success",
          outputs: {
            selected_lane:
              name === "logging-collector" && event_name === "workflow_dispatch" ? name : "all",
            run_all: "true",
            scheduled_k3d: String(event_name === "schedule"),
          },
        },
        slack: { result: "success" },
        "runtime-artifact": { result: "success" },
        "openshell-build-inputs": { result: "success" },
        "openshell-image-cache": { result: "success", outputs: { "source-sha": "a".repeat(40) } },
        "gateway-image-selection": {
          result: "success",
          outputs: { "use-runtime-artifact": "true" },
        },
      };
      const context = { github, needs, inputs: { lane: needs.preflight.outputs.selected_lane } };
      assert.equal(
        workflowCondition(job.if, context),
        (
          {
            "k3d-model": event_name === "schedule",
            "k3d-model-manual": event_name === "workflow_dispatch",
            "k3d-model-overrides": false,
            "logging-collector": event_name === "workflow_dispatch",
          } as Record<string, boolean>
        )[name] ?? true,
        `${name}: first attempt`,
      );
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
          github,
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
        { ref: "refs/tags/main", ref_type: "tag" },
        { repository: "other/repository" },
        { event_name: "pull_request" },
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
  const scheduled = {
    repository: mainRun.GITHUB_REPOSITORY,
    ref: mainRun.GITHUB_REF,
    ref_type: "branch",
    event_name: "schedule",
    run_id: "7",
    run_attempt: "1",
  };
  const group = (github: typeof scheduled, lane: string) =>
    workflowCondition(record(present(execution.jobs.preflight).concurrency).group, {
      github,
      inputs: { lane },
      format: (template: string, value: string) => template.replace("{0}", value),
    });
  const approved = { ...scheduled, event_name: "workflow_dispatch", run_id: "9" };
  assert.equal(group(scheduled, ""), group(approved, "all"));
  assert.notEqual(group(scheduled, ""), group(approved, "docker-model"));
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
  const github = {
    repository: mainRun.GITHUB_REPOSITORY,
    ref: mainRun.GITHUB_REF,
    ref_type: "branch",
    run_attempt: "1",
    event_name: "schedule",
  };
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
        github: { ...github, event_name, run_attempt: "2" },
        needs: { "manual-approval": { result: "skipped" } },
      }),
      true,
      "Retries reach preflight so refused manual reruns cannot silently skip every job",
    );
  }
  assert.equal(
    workflowCondition(manual.if, {
      github: { ...github, event_name: "workflow_dispatch", run_attempt: "2" },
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
        github: { ...github, event_name: "workflow_dispatch" },
        needs: { "manual-approval": { result } },
      }),
      result === "success",
    );
  }
}

test("Full Integration selects and aggregates exactly one k3d runtime job", async (t) => {
  const workflow = await readWorkflow("full-integration-execution");
  const source = await readFile(
    join(repositoryRoot, ".github/workflows/full-integration-execution.yml"),
    "utf8",
  );
  const directory = await temporaryDirectory(t, "k3d-aggregate-");
  const routes = ["k3d-model", "k3d-model-overrides", "k3d-model-manual"];
  const jobs = routes.map((name) => present(workflow.jobs[name]));
  assert.deepEqual(
    jobs.map((job) => job.needs),
    [
      ["preflight", "gateway-image-selection", "runtime-artifact"],
      ["preflight", "gateway-image-selection"],
      "preflight",
    ],
  );
  for (const job of jobs) {
    assert.equal(job.environment, "integration-main");
    const run = present(
      present(job.steps).find((step) => step.uses === "./.github/actions/run-ci-lane"),
    );
    assert.equal(record(run.with).lane, "k3d-model");
    assert.equal(record(run.with)["artifact-prefix"], "full-results");
  }
  const releaseSteps = present(present(workflow.jobs["k3d-model-manual"]).steps);
  const release = releaseSteps.findIndex(
    (step) => step.uses === "./.github/actions/select-integration-source",
  );
  assert.ok(
    release >= 0 &&
      release < releaseSteps.findIndex((step) => step.uses === "./.github/actions/run-ci-lane"),
  );
  assert.equal(
    workflowCondition(present(releaseSteps[release]).if, {
      inputs: { source_sha: "a".repeat(40) },
    }),
    true,
  );
  const github = {
    repository: mainRun.GITHUB_REPOSITORY,
    ref: mainRun.GITHUB_REF,
    ref_type: "branch",
    run_attempt: "1",
    workflow_ref:
      "openclaw/openclaw-enterprise/.github/workflows/full-integration.yml@refs/heads/main",
  };
  for (const [event_name, lane, mode, source_sha, expected] of [
    ["schedule", "all", "true", "", "k3d-model"],
    ["schedule", "all", "false", "", "k3d-model-overrides"],
    ["schedule", "k3d-model", "true", "", ""],
    ["schedule", "all", "true", "a".repeat(40), ""],
    ["workflow_dispatch", "all", "true", "", "k3d-model-manual"],
    ["workflow_dispatch", "k3d-model", "", "", "k3d-model-manual"],
    ["workflow_dispatch", "all", "true", "a".repeat(40), "k3d-model-manual"],
  ] as const) {
    const selected = { selected_lane: lane, run_all: String(lane === "all") };
    const scheduled_k3d = String(
      workflowCondition(record(present(workflow.jobs.preflight).outputs).scheduled_k3d, {
        github: { ...github, event_name },
        inputs: { source_sha },
        steps: { select: { outputs: selected } },
      }),
    );
    const needs = {
      preflight: {
        result: "success",
        outputs: { ...selected, scheduled_k3d },
      },
      "gateway-image-selection": { result: "success", outputs: { "use-runtime-artifact": mode } },
    };
    const context = { github: { ...github, event_name }, needs, inputs: { source_sha } };
    assert.deepEqual(
      routes.filter((_, i) => workflowCondition(jobs[i]?.if, context)),
      expected ? [expected] : [],
    );
    const names = jobs.map((job) => workflowCondition(job.name, context));
    assert.equal(new Set(names).size, routes.length);
    assert.deepEqual(
      routes.filter((_, i) => names[i] === "k3d Model Runtime"),
      expected ? [expected] : [],
    );
    if (!expected) {
      continue;
    }
    for (const [result, extra, outcome] of [
      ["success", "skipped", "success"],
      ["failure", "skipped", "failure"],
      ["success", "success", "missing"],
      ["failure", "success", "missing"],
      ["success", "cancelled", "missing"],
    ] as const) {
      const states: Record<string, { result: string }> = {};
      for (const name of routes) {
        states[name] = { result: name === expected ? result : extra };
      }
      const aggregate = spawnSync(process.execPath, ["--input-type=commonjs"], {
        input: jobStateProgram(source),
        encoding: "utf8",
        env: {
          GITHUB_EVENT_NAME: event_name,
          RUNNER_TEMP: directory,
          SELECTED_LANE: lane,
          NEEDS_JSON: JSON.stringify({ ...needs, ...states }),
        },
      });
      assert.equal(aggregate.status, 0, aggregate.stderr);
      const recorded = jsonRecord(await readFile(join(directory, "needs.json"), "utf8"));
      assert.deepEqual(recorded["k3d-model"], { result: outcome });
      assert.equal(recorded["k3d-model-overrides"], undefined);
      assert.equal(recorded["k3d-model-manual"], undefined);
    }
  }
});

test("scheduled k3d checks the image snapshot and producer before loading or falling back", async () => {
  const workflow = await readWorkflow("full-integration-execution");
  const sourceSha = "a".repeat(40);
  const valid = {
    "artifact-id": "75",
    "archive-sha256": "b".repeat(64),
    "source-sha": sourceSha,
    "run-id": mainRun.GITHUB_RUN_ID,
    "producer-attempt": "1",
  };
  const images = { "gateway-image": "", "agent-image": "", "use-runtime-artifact": "true" };
  const verify = (
    job: string,
    selection: typeof images,
    producer: unknown,
    gateway = "",
    agent = "",
  ) => {
    const steps = present(present(workflow.jobs[job]).steps);
    const index = steps.findIndex(
      (step) =>
        step.name === "Verify scheduled runtime selection" ||
        step.name === "Verify scheduled image overrides",
    );
    assert.ok(
      index >= 0 &&
        index < steps.findIndex((step) => step.uses === "./.github/actions/run-ci-lane"),
    );
    const step = present(steps[index]);
    const context = {
      needs: { "gateway-image-selection": { outputs: selection }, "runtime-artifact": producer },
      toJSON: JSON.stringify,
    };
    const env = Object.fromEntries(
      Object.entries(record(step.env)).map(([name, expression]) => [
        name,
        text(workflowCondition(expression, context)),
      ]),
    );
    return spawnSync("/bin/bash", ["-e", "-c", text(step.run)], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...mainRun,
        PATH: dirname(process.execPath),
        GITHUB_ACTIONS: "true",
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_SHA: sourceSha,
        GITHUB_JOB: job,
        GITHUB_WORKFLOW_REF:
          "openclaw/openclaw-enterprise/.github/workflows/full-integration.yml@refs/heads/main",
        OCC_TEST_KUBERNETES_GATEWAY_IMAGE: gateway,
        OCC_TEST_KUBERNETES_AGENT_IMAGE: agent,
        ...env,
      },
    });
  };
  for (const [result, upload, fields, allowed] of [
    ["success", "success", valid, true],
    ["skipped", undefined, {}, true],
    ["failure", "skipped", {}, true],
    ["failure", undefined, {}, false],
    ["cancelled", "skipped", {}, false],
    ["failure", "failure", {}, false],
    ["failure", "success", valid, false],
    ["failure", "skipped", { "source-sha": sourceSha }, false],
    ["success", "success", {}, false],
    ["success", "success", { ...valid, "artifact-id": "" }, false],
    ["success", "success", { ...valid, "source-sha": "f".repeat(40) }, false],
    ["success", "success", { ...valid, "run-id": "999" }, false],
    ["success", "success", { ...valid, "producer-attempt": "2" }, false],
  ] as const) {
    const producer = { result, outputs: { ...fields, "upload-outcome": upload } };
    const decision = verify("k3d-model", images, producer);
    assert.equal(decision.status, allowed ? 0 : 1, decision.stderr);
    if (!allowed) {
      assert.match(
        decision.stderr,
        /Shared runtime producer result or artifact outputs are invalid or incomplete/,
      );
    }
    if (allowed) {
      const action = present(
        present(present(workflow.jobs["k3d-model"]).steps).find(
          (step) => step.uses === "./.github/actions/run-ci-lane",
        ),
      );
      const inputs = record(action.with);
      const received = ["id", "sha256", "source-sha", "run-id", "attempt"].map(
        (key) =>
          workflowCondition(inputs["runtime-artifact-" + key], {
            needs: { "runtime-artifact": producer },
          }) ?? "",
      );
      assert.deepEqual(
        received,
        result === "success"
          ? ["75", "b".repeat(64), sourceSha, mainRun.GITHUB_RUN_ID, "1"]
          : ["", "", "", "", ""],
      );
    }
  }
  const overrides = {
    "gateway-image": "gateway",
    "agent-image": "agent",
    "use-runtime-artifact": "false",
  };
  const selected = verify("k3d-model-overrides", overrides, undefined, "gateway", "agent");
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(verify("k3d-model-overrides", overrides, undefined, "changed", "agent").status, 1);
  assert.equal(
    verify("k3d-model", images, { result: "skipped", outputs: {} }, "gateway", "agent").status,
    1,
  );
});

test("workflow gates scheduled and approved manual attempts before starting lanes", async () => {
  const workflow = await readWorkflow("full-integration");
  const triggers = record(workflow.on);
  assert.equal(triggers.push, undefined);
  assert.equal(array(triggers.schedule).length, 1);
  assert.equal(triggers.pull_request, undefined);
  const execution = await readWorkflow("full-integration-execution");
  assertLaneAdmission(workflow, execution);
  assertScheduledAdmission(execution);
  assertManualAdmission(workflow);
});

test("manual dev-up workflow prepares the complete lane and aggregates its exact source", async (t) => {
  const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
  const dispatcher = await readWorkflow("full-integration");
  const workflow = await readWorkflow("full-integration-execution");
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
  const groups = record(jsonRecord(await read("scripts/ci/test-suites.json")).groups);
  assert.ok(laneOptions.includes("dev-up-k3d"));
  assert.equal(triggers.push, undefined);
  assert.equal(array(triggers.schedule).length, 1);
  assert.equal(triggers.pull_request, undefined);
  assert.equal(triggers.pull_request_target, undefined);
  assert.equal(dispatchInputs.source_ref, undefined);
  for (const selected of [...Object.values(dispatcher.jobs), ...Object.values(workflow.jobs)]) {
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
  const queuedLanes = ["slack", "dev-up-k3d", "skipper-prepared-git-installed"];
  assert.equal(record(present(dispatcher.jobs.execute).concurrency).queue, undefined);
  const jobsWithQueue = Object.entries(workflow.jobs)
    .filter(([, job]) => optionalField(job.concurrency, "queue") !== undefined)
    .map(([lane]) => lane);
  assert.deepEqual(jobsWithQueue.sort(), ["preflight", "qa-matrix", ...queuedLanes].sort());
  const resourceQueues = new Set<string>();
  for (const lane of queuedLanes) {
    const job = present(workflow.jobs[lane]);
    assert.equal(job.needs, "preflight");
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
      {
        cell: "kubernetes/Codex",
        scenarios: ["http-chat", "console-secrets", "gateway-startup-credentials"],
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
        needs: { preflight: { result: "success", outputs: { selected_lane: lane } } },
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
  for (const lane of laneOptions) {
    if (lane !== "all") {
      assert.ok(array(groups.full).includes(lane), `all must require ${lane} results`);
    }
  }
  const privateGit = "skipper-prepared-git-installed";
  const gitJob = present(workflow.jobs[privateGit]);
  assert.equal(gitJob.environment, undefined);
  assert.deepEqual(gitJob.permissions, { contents: "read" });
  assert.equal(gitJob.needs, "preflight");
  assert.equal(gitJob["runs-on"], "ubuntu-22.04");
  for (const lane of [privateGit, "all", "dev-up-k3d"]) {
    assert.equal(
      workflowCondition(gitJob.if, {
        github: {
          repository: mainRun.GITHUB_REPOSITORY,
          ref: mainRun.GITHUB_REF,
          ref_type: "branch",
          run_attempt: "1",
          event_name: "workflow_dispatch",
        },
        needs: { preflight: { result: "success", outputs: { selected_lane: lane } } },
      }),
      [privateGit, "all"].includes(lane),
    );
  }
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
