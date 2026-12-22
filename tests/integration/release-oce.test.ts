import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { validateProducer, validateQualification } from "../../scripts/ci/release-oce.ts";
import { githubReads, preparePatchCheckout, previousReceipt } from "../helpers/release-patch.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { present, record, text } from "./full-integration-json-fixture.ts";
import { readWorkflow, workflowCondition } from "./full-integration-workflow-fixture.ts";

const repo = { full_name: "openclaw/openclaw-enterprise", private: false, default_branch: "main" };
const sha = "a".repeat(40);
const dispatchSha = "c".repeat(40);
const recoverySha = "d".repeat(40);
const hex = "b".repeat(64);
const producer = {
  id: 123,
  workflow_id: 89,
  path: ".github/workflows/release-oce.yml",
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: dispatchSha,
  repository: repo,
  head_repository: repo,
  status: "completed",
  conclusion: "failure",
  run_attempt: 1,
};
const jobs = [
  "Approve release",
  "Verify approval",
  "Full Integration / Full Integration Aggregate",
  "Record qualified release",
].map((name) => ({ name, head_sha: dispatchSha, status: "completed", conclusion: "success" }));
const inputs: NodeJS.ProcessEnv = {
  GITHUB_RUN_ID: "123",
  GITHUB_RUN_ATTEMPT: "1",
  SOURCE_SHA: sha,
  GITHUB_WORKFLOW_SHA: dispatchSha,
  GITHUB_SHA: dispatchSha,
  GITHUB_REPOSITORY: repo.full_name,
  GITHUB_WORKFLOW_REF: repo.full_name + "/.github/workflows/release-oce.yml@refs/heads/main",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REF_PROTECTED: "true",
  FULL_SUITE: `all:${sha}:123:1`,
  VERSION: "1.2.3",
  IMAGE_VERSION: "1.2.3",
  CLI_VERSION: "v1.2.3",
  IMAGE_CONTROLLER: `sha256:${hex}`,
  IMAGE_RUNTIME: `sha256:${"c".repeat(64)}`,
  CHART_SHA256: hex,
  CLI_SHA256SUMS_DIGEST: hex,
  PUBLISH: "true",
  IMAGE_TAG: "candidate",
  GITHUB_ACTOR: "dispatcher",
};

test("release requires successful full coverage for the reviewed SHA, run and first attempt", () => {
  const good = validateQualification(inputs);
  assert.equal(good.alias, "candidate");
  assert.equal(good.source, sha);
  assert.equal(good.workflowSha, dispatchSha);
  assert.equal(validateQualification({ ...inputs, IMAGE_TAG: "" }).alias, "latest");
  for (const changed of [
    { FULL_SUITE: undefined },
    { FULL_SUITE: `all:${sha}:124:1` },
    { FULL_SUITE: `all:${sha}:123:2` },
    { FULL_SUITE: `docker-model:${sha}:123:1` },
    { SOURCE_SHA: "f".repeat(40) },
    { FULL_SUITE: `all:${dispatchSha}:123:1` },
    { IMAGE_CONTROLLER: "" },
    { CHART_SHA256: "" },
    { CLI_SHA256SUMS_DIGEST: "" },
    { CLI_VERSION: "v1.2.2" },
    { IMAGES_ONLY: "true" },
    { IMAGE_TAG: "sha-latest" },
    { IMAGE_TAG: "bootstrap-current" },
    { IMAGE_TAG: "1.2.3" },
  ]) {
    assert.throws(
      () => validateQualification({ ...inputs, ...changed }),
      assert.AssertionError,
      JSON.stringify(changed),
    );
  }
  // A failed release can have a green preparation job even if the actual full
  // aggregate failed or was skipped. Recovery checks the original attempt's jobs.
  const recovery = {
    ...inputs,
    GITHUB_WORKFLOW_SHA: recoverySha,
    GITHUB_SHA: recoverySha,
    RECOVERY_RUN_ID: "123",
  };
  validateProducer(producer, jobs, recovery);
  for (const changed of [
    { path: ".github/workflows/container-publish.yml" },
    { run_attempt: 2 },
    { head_sha: "f".repeat(40) },
    { status: "in_progress" },
  ]) {
    assert.throws(
      () => validateProducer({ ...producer, ...changed }, jobs, recovery),
      assert.AssertionError,
    );
  }
  for (const name of jobs.map((job) => job.name)) {
    for (const conclusion of ["cancelled", "skipped", "failure", "missing"]) {
      const evidence = jobs.flatMap((job) =>
        job.name !== name ? [job] : conclusion === "missing" ? [] : [{ ...job, conclusion }],
      );
      assert.throws(
        () => validateProducer(producer, evidence, recovery),
        assert.AssertionError,
        `${name} ${conclusion}`,
      );
    }
  }
});

function publishEnvironment(api: string) {
  return {
    [api + "/environments/container-publish"]: {
      name: "container-publish",
      can_admins_bypass: false,
      deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
    },
    [api + "/environments/container-publish/deployment-branch-policies"]: {
      branch_policies: [{ name: "main", type: "branch" }],
    },
  };
}

test("recovery consumes the recorded inventory and rejects rehearsal, replaced or expired artifacts", async (t) => {
  const directory = await temporaryDirectory(t, "oce-release-evidence-");
  const fixture = await githubReads(directory);
  const api = "/repos/openclaw/openclaw-enterprise/actions";
  const artifactPath = api + "/runs/123/artifacts";
  const artifacts = ["container-controller", "container-runtime", "release-chart", "occ-cli"].map(
    (prefix, index) => ({
      name: prefix + "-123-1",
      id: 1200 + index,
      expired: false,
      digest: `sha256:${hex}`,
    }),
  );
  const repositoryPath = "/repos/" + repo.full_name;
  const compare = (head: string) => `${repositoryPath}/compare/${sha}...${head}`;
  const metadata: Record<string, unknown> = {
    [repositoryPath]: repo,
    ...publishEnvironment(repositoryPath),
    [compare("main")]: { status: "ahead" },
    [compare(dispatchSha)]: { status: "ahead" },
    [compare(recoverySha)]: { status: "ahead" },
    [artifactPath]: { artifacts },
    [api + "/workflows/release-oce.yml"]: { id: 89, path: producer.path, state: "active" },
    [api + "/runs/123"]: producer,
    [api + "/runs/123/attempts/1/jobs"]: { jobs },
  };
  const command = (
    operation: "admit" | "record" | "verify",
    changed: NodeJS.ProcessEnv = {},
    observed = metadata,
  ) => {
    const result = spawnSync(
      process.execPath,
      ["--import", fixture, "scripts/ci/release-oce.ts", operation, directory],
      {
        env: {
          ...inputs,
          GH_TOKEN: "fixture",
          RELEASE_API: JSON.stringify(observed),
          GITHUB_OUTPUT: join(directory, "output"),
          GITHUB_STEP_SUMMARY: join(directory, "summary"),
          ...changed,
        },
        encoding: "utf8",
      },
    );
    assert.equal(result.error, undefined);
    return result;
  };
  const fresh = {
    GITHUB_RUN_ID: "789",
    GITHUB_WORKFLOW_SHA: recoverySha,
    GITHUB_SHA: recoverySha,
    RECOVERY_RUN_ID: "123",
  };
  // The reviewed commit is already behind protected main at the initial
  // dispatch. Neither the original release nor its recovery has a push CI run.
  for (const context of [{ GITHUB_WORKFLOW_SHA: dispatchSha }, fresh]) {
    const admitted = command("admit", context);
    assert.equal(admitted.status, 0, admitted.stderr);
    const head = context.GITHUB_WORKFLOW_SHA;
    const unrelated = command("admit", context, {
      ...metadata,
      [compare(head)]: { status: "diverged" },
    });
    assert.notEqual(unrelated.status, 0, unrelated.stdout);
  }
  assert.notEqual(command("admit", { GITHUB_REF_PROTECTED: "false" }).status, 0);
  assert.equal(command("admit", { IMAGES_ONLY: "true" }).status, 0);
  assert.match(
    command("admit", { IMAGES_ONLY: "true", PUBLISH: "false" }).stderr,
    /requires publish/,
  );
  // Each recovery must use a producer from the same release mode.
  assert.notEqual(command("admit", { ...fresh, IMAGES_ONLY: "true" }).status, 0);
  const imagesProducer = {
    ...metadata,
    [api + "/runs/123/attempts/1/jobs"]: {
      jobs: [
        ...jobs.slice(0, 2),
        {
          ...jobs[0],
          name: "Publish images only (Full Integration skipped)",
          conclusion: "failure",
        },
      ],
    },
  };
  const imageRecovery = command("admit", { ...fresh, IMAGES_ONLY: "true" }, imagesProducer);
  assert.equal(imageRecovery.status, 0, imageRecovery.stderr);
  // A publisher can time out between alias writes. GitHub can report the
  // overall run as failed even when the job conclusion is timed_out.
  for (const conclusion of ["failure", "timed_out"]) {
    const timedOut = command(
      "admit",
      { ...fresh, IMAGES_ONLY: "true" },
      {
        ...metadata,
        [api + "/runs/123"]: { ...producer, conclusion },
        [api + "/runs/123/attempts/1/jobs"]: {
          jobs: [
            ...jobs.slice(0, 2),
            {
              ...jobs[0],
              name: "Publish images only (Full Integration skipped) / Publish images",
              conclusion: "timed_out",
            },
          ],
        },
      },
    );
    assert.equal(timedOut.status, 0, timedOut.stderr);
  }
  assert.notEqual(
    command("admit", fresh, {
      ...metadata,
      [api + "/runs/123"]: { ...producer, conclusion: "timed_out" },
    }).status,
    0,
  );
  assert.notEqual(command("admit", fresh, imagesProducer).status, 0);
  const rehearsal = command("record", { PUBLISH: "false" });
  assert.equal(rehearsal.status, 0, rehearsal.stderr);
  assert.match(command("verify", fresh).stderr, /rehearsal/i);
  const qualified = command("record");
  assert.equal(qualified.status, 0, qualified.stderr);
  const manifest = record(JSON.parse(await readFile(join(directory, "release.json"), "utf8")));
  assert.equal(manifest.source, sha);
  assert.equal(manifest.workflowSha, dispatchSha);
  assert.equal(manifest.suite, `all:${sha}:123:1`);
  assert.equal(Object.hasOwn(manifest, "ci"), false);
  assert.equal(Object.hasOwn(manifest, "ciAttempt"), false);
  const current = command("verify");
  assert.equal(current.status, 0, current.stderr);
  const resolved = command("verify", fresh);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.match(await readFile(join(directory, "output"), "utf8"), new RegExp(`cli_digest=${hex}`));
  for (const invalid of [{ IMAGE_TAG: "latest" }, { VERSION: "1.2.4" }]) {
    assert.notEqual(command("verify", { ...fresh, ...invalid }).status, 0);
  }
  await writeFile(
    join(directory, "release.json"),
    JSON.stringify({ ...manifest, workflowSha: recoverySha }),
  );
  assert.notEqual(
    command("verify", fresh).status,
    0,
    "Recovery must bind the original workflow commit.",
  );
  await writeFile(join(directory, "release.json"), JSON.stringify(manifest));
  for (const changed of [{ id: 2200 }, { expired: true }, { digest: `sha256:${"d".repeat(64)}` }]) {
    const moved = artifacts.map((item, index) => (index === 0 ? { ...item, ...changed } : item));
    const rejected = command("verify", fresh, {
      ...metadata,
      [artifactPath]: { artifacts: moved },
    });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /inventory changed|artifact expired/i);
  }
});

test("only approved publish runs can enter the shared lock and move aliases after the CLI", async (t) => {
  const release = await readWorkflow("release-oce");
  const dispatch = record(record(release.on).workflow_dispatch);
  assert.deepEqual(Object.keys(record(release.on)), ["workflow_dispatch"]);
  assert.equal(record(record(dispatch.inputs).publish).default, false);
  assert.equal(Object.hasOwn(record(dispatch.inputs), "ci_run_id"), false);
  const publish = present(release.jobs.publish);
  assert.deepEqual(release.permissions, {});
  assert.deepEqual(publish.concurrency, {
    group: "enterprise-container-publish",
    "cancel-in-progress": false,
  });
  for (const [id, job] of Object.entries(release.jobs)) {
    const permissions = record(job.permissions ?? {});
    assert.notEqual(permissions["pull-requests"], "write", id);
    if (!["publish", "publish-images", "branch", "closeout"].includes(id)) {
      assert.ok(!Object.values(permissions).includes("write"), id);
    }
  }
  // Creating a branch requires both the opt-in and dispatcher approval. A failed
  // or cancelled branch job must stop publication.
  const branch = present(release.jobs.branch);
  const source = present(release.jobs.source);
  assert.equal(record(record(dispatch.inputs).bump_patch).default, false);
  assert.equal(branch.needs, "approval");
  assert.deepEqual(branch.permissions, { contents: "write" });
  assert.equal(workflowCondition(branch.if, { inputs: { bump_patch: false } }), false);
  const selectsSource = (bump: boolean, branchResult: string, approval = "success") =>
    workflowCondition(source.if, {
      inputs: { bump_patch: bump },
      needs: {
        validate: { result: "success" },
        approval: { result: approval },
        branch: { result: branchResult },
      },
    });
  assert.equal(selectsSource(false, "skipped"), true);
  assert.equal(selectsSource(true, "success"), true);
  for (const outcome of ["failure", "skipped", "cancelled"]) {
    assert.equal(selectsSource(true, outcome), false);
    assert.equal(selectsSource(true, "success", outcome), false);
    assert.equal(selectsSource(false, "skipped", outcome), false);
  }
  const selected = (recovery = "", result = "success") => ({ result, outputs: { recovery } });
  const permitsPublication = (
    publishInput: boolean,
    recovery: string,
    qualified: string,
    sourceResult = "success",
  ) =>
    workflowCondition(publish.if, {
      inputs: { publish: publishInput, recovery_run_id: recovery },
      needs: {
        source: selected(recovery, sourceResult),
        qualify: { result: qualified },
      },
    });
  assert.equal(permitsPublication(false, "", "success"), false);
  assert.equal(permitsPublication(true, "", "success"), true);
  for (const outcome of ["skipped", "failure", "cancelled"]) {
    assert.equal(permitsPublication(true, "", outcome), false);
    assert.equal(permitsPublication(true, "", "success", outcome), false);
  }
  assert.equal(permitsPublication(true, "123", "skipped"), true);
  assert.equal(permitsPublication(true, "123", "skipped", "failure"), false);

  const imagesOnly = present(release.jobs["publish-images"]);
  const imagePublisher = "./.github/workflows/publish-oce-images.yml";
  const override = {
    inputs: { publish: true, recovery_run_id: "", images_only: true },
    needs: { source: selected(), prepare: { result: "success" } },
  };
  assert.equal(record(record(dispatch.inputs).images_only).default, false);
  assert.deepEqual(imagesOnly.concurrency, publish.concurrency);
  assert.deepEqual(imagesOnly.needs, ["source", "prepare"]);
  assert.deepEqual(imagesOnly.permissions, {
    contents: "read",
    actions: "read",
    packages: "write",
  });
  assert.equal(imagesOnly.uses, imagePublisher);
  assert.equal(workflowCondition(imagesOnly.if, override), true);
  for (const changed of [{ publish: false }, { images_only: false }]) {
    assert.equal(
      workflowCondition(imagesOnly.if, { ...override, inputs: { ...override.inputs, ...changed } }),
      false,
    );
  }
  const retry = {
    inputs: { ...override.inputs, recovery_run_id: "123" },
    needs: { source: selected("123"), prepare: { result: "skipped" } },
  };
  assert.equal(workflowCondition(imagesOnly.if, retry), true);
  assert.equal(
    workflowCondition(imagesOnly.if, {
      ...retry,
      needs: { ...retry.needs, source: selected("123", "failure") },
    }),
    false,
  );
  for (const id of ["qualify", "integration", "cli", "publish"]) {
    assert.equal(workflowCondition(present(release.jobs[id]).if, override), false);
  }
  const preparation = record(present(release.jobs.prepare).with);
  assert.equal(preparation.assemble_images, true);
  assert.equal(workflowCondition(preparation.prepare_chart, override), false);
  assert.equal(
    workflowCondition(preparation.prepare_chart, { inputs: { images_only: false } }),
    true,
  );

  const integration = present(release.jobs.integration);
  assert.equal(integration.uses, "./.github/workflows/ci.yml");
  assert.equal(record(integration.with).request, "full-integ");
  assert.equal(record(integration.with).lane, "all");
  for (const id of ["prepare", "integration", "cli", "publish-images", "publish"]) {
    const job = present(release.jobs[id]);
    const call = record(job.with);
    assert.equal(call.source_sha, "${{ needs.source.outputs.sha }}");
    assert.equal(call.patch_base, "${{ needs.source.outputs.patch_base }}");
    for (const result of ["failure", "cancelled", "skipped"]) {
      assert.equal(
        workflowCondition(job.if, {
          inputs: { publish: true, bump_patch: true, images_only: id === "publish-images" },
          needs: {
            source: selected("", result),
            qualify: { result: "success" },
            prepare: { result: "success" },
          },
        }),
        false,
        id,
      );
    }
  }
  assert.equal(release.jobs.approve?.environment, "integration-main-approval");
  assert.ok(present(source.needs).includes("approval"));
  assert.equal(integration.needs, "source");
  // Recovery reads the original run's job names. Keep the aggregate directly
  // under the release caller and pass its proof to the qualification step.
  const matrix = await readWorkflow("ci");
  const aggregate = present(matrix.jobs["full-aggregate"]);
  const aggregateName = `${text(integration.name)} / ${text(aggregate.name)}`;
  assert.ok(
    jobs.some(({ name }) => name === aggregateName),
    aggregateName,
  );
  const matrixOutputs = record(record(record(matrix.on).workflow_call).outputs);
  assert.equal(
    record(matrixOutputs.full_suite).value,
    "${{ jobs.full-aggregate.outputs.full_suite }}",
  );
  const cliPrepare = present(release.jobs.cli);
  assert.deepEqual(cliPrepare.needs, ["source", "prepare"]);
  assert.equal(
    workflowCondition(cliPrepare.if, {
      ...retry,
      inputs: { images_only: false, recovery_run_id: "123" },
    }),
    false,
  );
  // Preserve the prepared chart's full image references across each reusable
  // workflow. The separate assembly digests still feed qualification and images-only.
  const chartPreparation = await readWorkflow("release-chart-prepare");
  const containers = await readWorkflow("container-check");
  const cliPackage = await readWorkflow("cli-release-prepare");
  const packageStep = present(
    cliPackage.jobs.prepare?.steps?.find((step) => step.id === "package"),
  );
  for (const image of ["controller", "runtime"]) {
    const key = `${image}_image`;
    assert.equal(
      record(present(chartPreparation.jobs.chart).outputs)[key],
      `\${{ steps.package.outputs.${key} }}`,
    );
    for (const workflow of [chartPreparation, containers]) {
      const outputs = record(record(record(workflow.on).workflow_call).outputs);
      assert.equal(record(outputs[key]).value, `\${{ jobs.chart.outputs.${key} }}`);
    }
    assert.equal(record(cliPrepare.with)[key], `\${{ needs.prepare.outputs.${key} }}`);
    assert.equal(
      record(packageStep.env)[`RELEASE_${image.toUpperCase()}_IMAGE`],
      `\${{ inputs.${key} }}`,
    );
  }
  const gate = present(
    release.jobs.qualify?.steps?.find((step) => record(step.env ?? {}).FULL_SUITE !== undefined),
  );
  assert.equal(record(gate.env).FULL_SUITE, "${{ needs.integration.outputs.full_suite }}");
  const directory = await temporaryDirectory(t, "oce-release-job-gate-");
  const success = { INTEGRATION_RESULT: "success", IMAGE_RESULT: "success", CLI_RESULT: "success" };
  for (const key of Object.keys(success)) {
    for (const outcome of ["skipped", "failure", "cancelled"]) {
      // Execute the shipped gate. GitHub supplies the outcome and runs shell
      // steps with errexit. A rejected result must fail before writing evidence.
      const result = spawnSync("bash", ["--noprofile", "--norc", "-ec", text(gate.run)], {
        env: { ...process.env, ...success, [key]: outcome, RUNNER_TEMP: directory },
        encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.equal(result.stderr, "");
    }
  }
  const wrapper = await readWorkflow("release-oce-publish");
  const stages = Object.entries(wrapper.jobs);
  const [immutableId, immutable] = present(
    stages.find(([, job]) => record(job.with ?? {}).phase === "immutable"),
  );
  const [chartId, chart] = present(
    stages.find(([, job]) => record(job.with ?? {}).phase === "chart"),
  );
  const [cliId, cli] = present(
    stages.find(([, job]) => job.uses === "./.github/workflows/cli-release-publish.yml"),
  );
  const [, aliases] = present(stages.find(([, job]) => record(job.with ?? {}).phase === "aliases"));
  assert.equal(immutable.uses, imagePublisher);
  assert.equal(aliases.uses, imagePublisher);
  assert.ok([chart.needs].flat().includes(immutableId));
  assert.ok([cli.needs].flat().includes(chartId));
  assert.ok([aliases.needs].flat().includes(cliId));
  assert.equal(aliases["continue-on-error"], undefined);
  assert.equal(cli["continue-on-error"], undefined);
  // Permission ceilings follow the public destination. The locked wrapper may
  // delegate package writes to the registry and repository writes to release assets.
  assert.equal(record(aliases.permissions).contents, "read");
  assert.equal(record(aliases.permissions).packages, "write");
  assert.equal(record(cli.permissions).contents, "write");
  assert.notEqual(record(cli.permissions).packages, "write");
});

function formatJobName(template: string, ...args: string[]) {
  return template.replace(/\{(\d+)\}/gu, (_, index: string) => present(args[Number(index)]));
}

test("the version PR follows successful publication of the selected patch in either mode", async () => {
  const workflow = await readWorkflow("release-oce");
  const selection = present(workflow.jobs.source);
  const outputs = record(selection.outputs);
  // Exercise the actual job outputs, including the fallback after a skipped branch job.
  const selected = (branchSha: string, patchBase: string, imagesOnly = false) => {
    const context = {
      inputs: {
        source_sha: dispatchSha,
        bump_patch: !!branchSha,
        images_only: imagesOnly,
        image_tag: imagesOnly ? "candidate" : "",
      },
      github: { workflow_sha: dispatchSha, run_id: "123" },
      format: formatJobName,
      needs: {
        branch: { outputs: { source: branchSha } },
        validate: { outputs: { patch_base: patchBase } },
      },
    };
    return {
      name: workflowCondition(selection.name, context),
      sha: workflowCondition(outputs.sha, context),
      patch_base: workflowCondition(outputs.patch_base, context),
    };
  };
  const patch = selected(sha, "");
  assert.deepEqual(patch, {
    name: `Patch ${dispatchSha} ${sha} full latest 123`,
    sha,
    patch_base: dispatchSha,
  });
  assert.equal(selected(sha, "", true).name, `Patch ${dispatchSha} ${sha} images candidate 123`);
  assert.deepEqual(selected("", ""), {
    name: "Select approved release source",
    sha: dispatchSha,
    patch_base: "",
  });
  assert.equal(selected("", sha).patch_base, sha);
  const closeout = present(workflow.jobs.closeout);
  assert.deepEqual(
    new Set([closeout.needs].flat()),
    new Set(["source", "publish", "publish-images"]),
  );
  assert.deepEqual(closeout.permissions, {
    contents: "write",
    actions: "read",
    "pull-requests": "read",
  });
  // Only a post-publication main job may read the existing model key.
  assert.deepEqual(closeout.environment, { name: "integration-main", deployment: false });
  const token = present(closeout.steps?.find((step) => step.id === "barnacle"));
  assert.match(text(token.uses), /^actions\/create-github-app-token@[a-f0-9]{40}$/u);
  assert.deepEqual(token.with, {
    "client-id": "Iv23liqHwxPRQvijJgQH",
    "private-key": "${{ secrets.GH_APP_PRIVATE_KEY }}",
    owner: "openclaw",
    repositories: "openclaw-enterprise",
    "permission-pull-requests": "write",
  });
  // Preserve the manual PR link even when the App cannot issue a token.
  assert.equal(token["continue-on-error"], true);
  const openPr = present(closeout.steps?.find((step) => step.id === "version-pr"));
  assert.equal(record(openPr.env).GH_TOKEN, "${{ github.token }}");
  assert.equal(record(openPr.env).OCE_CHANGELOG_MODEL, "${{ secrets.OCE_CHANGELOG_MODEL }}");
  assert.equal(record(openPr.env).CHANGELOG_OPENAI_API_KEY, "${{ secrets.OPENAI_API_KEY }}");
  assert.equal(record(openPr.env).PR_TOKEN, "${{ steps.barnacle.outputs.token }}");
  assert.equal(openPr["continue-on-error"], true);
  const source = { result: "success", outputs: patch };
  for (const imagesOnly of [false, true]) {
    const publisher = imagesOnly ? "publish-images" : "publish";
    const other = imagesOnly ? "publish" : "publish-images";
    const inputs = { publish: true, images_only: imagesOnly };
    const needs = { source, [publisher]: { result: "success" }, [other]: { result: "skipped" } };
    const permits = (changes: Record<string, unknown>): unknown =>
      workflowCondition(closeout.if, { needs, inputs, ...changes });
    assert.equal(permits({}), true);
    assert.equal(permits({ cancelled: () => true }), false);
    assert.equal(permits({ inputs: { ...inputs, publish: false } }), false);
    assert.equal(permits({ inputs: { ...inputs, images_only: !imagesOnly } }), false);
    assert.equal(
      permits({ needs: { ...needs, source: { ...source, outputs: selected("", "") } } }),
      false,
    );
    for (const result of ["skipped", "failure", "cancelled"]) {
      assert.equal(permits({ needs: { ...needs, [publisher]: { result } } }), false);
      assert.equal(permits({ needs: { ...needs, source: { ...source, result } } }), false);
    }
  }
});

async function bumpMain(patch: Awaited<ReturnType<typeof preparePatchCheckout>>) {
  const { checkout, chart, manifest, git } = patch;
  const current = git(checkout, "rev-parse", "HEAD");
  git(checkout, "checkout", "-q", "main");
  await writeFile(join(checkout, "package.json"), manifest("later", "0.1.10"));
  await writeFile(join(checkout, chart), 'version: 0.1.10\nappVersion: "0.1.10"\n');
  git(checkout, "commit", "-qam", "Another version bump on main");
  git(checkout, "push", "-q", "origin", "main");
  git(checkout, "checkout", "-q", "--detach", current);
}

test("the release stays on the approved patch while unrelated changes land on main", async (t) => {
  const patch = await preparePatchCheckout(t);
  const {
    root,
    origin,
    checkout,
    base,
    source,
    branch,
    observed,
    git,
    ref,
    command,
    manifest,
    chart,
  } = patch;
  const tip = git(checkout, "rev-parse", "main");
  assert.equal(git(origin, "show", "main:package.json"), manifest("later", "0.1.9").trim());
  assert.equal(
    git(origin, "show", source + ":package.json"),
    manifest("original", "0.1.10").trim(),
  );
  assert.equal(git(origin, "show", source + ":" + chart), 'version: 0.1.10\nappVersion: "0.1.10"');

  // A fresh runner has only main. It must fetch the exact version branch and
  // leave the trusted workflow checkout at the dispatch commit.
  const runner = join(root, "runner");
  git(
    root,
    "clone",
    "--quiet",
    "--no-local",
    "--single-branch",
    "--branch",
    "main",
    origin,
    runner,
  );
  git(runner, "checkout", "--quiet", "--detach", base);
  const selected = { SOURCE_SHA: source, RELEASE_PATCH_BASE: base };
  const checked = command(runner, "check", selected);
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(
    git(runner, "show", source + ":package.json"),
    manifest("original", "0.1.10").trim(),
  );
  assert.equal(git(runner, "rev-parse", "HEAD"), base);
  for (const change of [
    { SOURCE_SHA: tip },
    { RELEASE_PATCH_BASE: tip },
    { RELEASE_PATCH_BASE: "" },
  ]) {
    assert.notEqual(command(runner, "check", { ...selected, ...change }).status, 0);
  }

  // The cached source object must not hide a changed or deleted remote ref.
  git(origin, "update-ref", ref, tip);
  assert.match(command(runner, "check", selected).stderr, /release branch or tag changed/);
  // Even a matching branch head cannot authorize a non-version edit.
  assert.notEqual(
    command(runner, "check", {
      SOURCE_SHA: tip,
      RELEASE_PATCH_BASE: base,
    }).status,
    0,
  );
  // The exact version tree must still have only the approved base as its parent.
  const tree = git(origin, "rev-parse", source + "^{tree}");
  const merge = git(origin, "commit-tree", tree, "-p", base, "-p", tip, "-m", "Extra parent");
  git(origin, "update-ref", ref, merge);
  assert.notEqual(command(runner, "check", { ...selected, SOURCE_SHA: merge }).status, 0);
  git(origin, "update-ref", "-d", ref);
  assert.notEqual(command(runner, "check", selected).status, 0);
  for (const invalid of [{ PUBLISH: "false" }, { RECOVERY_RUN_ID: "123" }, { SOURCE_SHA: tip }]) {
    assert.notEqual(command(checkout, "create", invalid, observed).status, 0);
  }
  assert.equal(git(origin, "branch", "--list", branch), "");
  git(origin, "update-ref", ref, source);
  const duplicate = command(checkout, "create", { GITHUB_RUN_ID: "124" }, observed);
  assert.match(duplicate.stderr, /already exists/);
  assert.equal(git(origin, "rev-parse", ref), source);

  // Reject a stale dispatch even when there is no branch collision.
  await bumpMain(patch);
  git(origin, "update-ref", "-d", ref);
  assert.match(command(checkout, "create", {}, observed).stderr, /Another version bump landed/);
  assert.equal(git(origin, "branch", "--list", branch), "");
});

test("a pinned patch retries checks only before publication starts", async (t) => {
  const patch = await preparePatchCheckout(t, false);
  const { root, checkout, git, api, env, base, source } = patch;
  const recovery = git(checkout, "rev-parse", "main");
  git(checkout, "checkout", "-q", "--detach", recovery);
  const dispatch = {
    source_sha: source,
    bump_patch: "false",
    publish: "true",
    images_only: "false",
    image_tag: "",
    recovery_run_id: "123",
  };
  await writeFile(env.GITHUB_EVENT_PATH, JSON.stringify({ inputs: dispatch }));
  const recoveryEnv = {
    SOURCE_SHA: source,
    GITHUB_SHA: recovery,
    GITHUB_WORKFLOW_SHA: recovery,
    GITHUB_RUN_ID: "456",
    RECOVERY_RUN_ID: "123",
    BUMP_PATCH: "false",
  };
  const actions = api + "/actions";
  const run = actions + "/runs/123";
  const selectedJob = `Patch ${base} ${source} full latest 123`;
  const admitted = (
    publication: string,
    qualified: string,
    { selection = "success", name = selectedJob, branch = "success", workflowSha = base } = {},
  ) => {
    const originalJobs = [
      ["Approve release", "success"],
      ["Verify approval", "success"],
      ["Create version branch", branch],
      [name, selection],
      ["Full Integration / Full Integration Aggregate", qualified],
      ["Record qualified release", qualified],
      ["Publish / Immutable / Publish images", publication],
      ["Publish images only (Full Integration skipped)", "skipped"],
    ].map(([name, conclusion]) => ({
      name,
      conclusion,
      status: "completed",
      head_sha: workflowSha,
    }));
    return patch.command(checkout, "admit", recoveryEnv, {
      ...patch.observed,
      ...publishEnvironment(api),
      [actions + "/workflows/release-oce.yml"]: { id: 89, path: producer.path, state: "active" },
      [run]: { ...producer, head_sha: workflowSha },
      [run + "/attempts/1/jobs"]: { jobs: originalJobs },
    });
  };
  // Exercise the shipped workflow's producer selection. Rebuilding after a
  // partial publication must never create a second set of bytes for the tag.
  const workflow = await readWorkflow("release-oce");
  const sourceJob = present(workflow.jobs.source);
  const selectedRecovery = async () => {
    const context = {
      inputs: { ...dispatch, bump_patch: false, images_only: false },
      github: { workflow_sha: recovery, run_id: recoveryEnv.GITHUB_RUN_ID },
      format: formatJobName,
      needs: {
        branch: { outputs: { source: "" } },
        validate: {
          outputs: {
            retry: await patch.output("retry"),
            patch_base: await patch.output("patch_base"),
          },
        },
      },
    };
    return {
      name: workflowCondition(sourceJob.name, context),
      recovery: workflowCondition(record(sourceJob.outputs).recovery, context),
    };
  };
  const retried = { name: `Patch ${base} ${source} full latest 456`, recovery: "" };
  // The destination check may have failed after creating the version branch.
  const preflight = admitted("skipped", "skipped", { selection: "failure" });
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.deepEqual(await selectedRecovery(), retried);
  const retry = admitted("skipped", "failure");
  assert.equal(retry.status, 0, retry.stderr);
  assert.deepEqual(await selectedRecovery(), retried);
  // A fresh integration runner on newer main has neither the old base nor the patch.
  const runner = join(root, "retry");
  git(
    root,
    "clone",
    "--quiet",
    "--no-local",
    "--depth=1",
    "--branch",
    "main",
    patch.origin,
    runner,
  );
  const selected = patch.command(runner, "check", {
    ...recoveryEnv,
    RELEASE_PATCH_BASE: await patch.output("patch_base"),
  });
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(git(runner, "rev-parse", source + "^"), base);
  const resume = admitted("failure", "success");
  assert.equal(resume.status, 0, resume.stderr);
  const recovered = { name: selectedJob, recovery: "123" };
  assert.deepEqual(await selectedRecovery(), recovered);
  // A requalification on a newer main also owns its published artifacts,
  // although branch creation was skipped in that producer run.
  const requalified = admitted("failure", "success", { branch: "skipped", workflowSha: recovery });
  assert.equal(requalified.status, 0, requalified.stderr);
  assert.deepEqual(await selectedRecovery(), recovered);
  for (const name of [
    selectedJob.replace("full", "images"),
    selectedJob.replace("latest", "candidate"),
    selectedJob.replace(/ 123$/u, " 789"),
    selectedJob.replace(source, recovery),
  ]) {
    assert.notEqual(admitted("skipped", "failure", { name }).status, 0, name);
  }
  for (const branch of ["failure", "cancelled"]) {
    assert.notEqual(admitted("skipped", "failure", { branch }).status, 0, branch);
  }
  assert.match(admitted("failure", "failure").stderr, /Unexpected original job outcome/);
  await bumpMain(patch);
  assert.match(admitted("skipped", "failure").stderr, /Another version bump landed/);
});

async function closeoutFixture(t: TestContext, imagesOnly: boolean, legacy = false) {
  const patch = await preparePatchCheckout(t, imagesOnly);
  const { root, checkout, api, command, source, base, previous, env } = patch;
  const requests = join(root, "requests");
  const summary = join(root, "closeout.md");
  const highlights = join(root, "highlights");
  await writeFile(highlights, "");
  const actions = api + "/actions";
  const releasedAt = "2026-05-01T04:00:00Z";
  const rehearsedAt = "2026-05-02T04:00:00Z";
  // A newer rehearsal did not publish. A successful publication still counts
  // when a later step failed, or when it recovered a different producer's bytes.
  const published = {
    ...producer,
    id: 101,
    status: "in_progress",
    run_attempt: 2,
    head_sha: imagesOnly && !legacy ? previous : base,
    created_at: "2026-05-01T03:00:00Z",
    updated_at: releasedAt,
  };
  const rehearsal = {
    ...producer,
    id: 102,
    head_sha: base,
    conclusion: "success",
    created_at: "2026-05-02T03:00:00Z",
    updated_at: rehearsedAt,
  };
  const full = "Publish / Aliases / aliases";
  const images = "Publish images only (Full Integration skipped) / Publish images";
  const jobs = [
    ...(legacy
      ? []
      : [
          ["Create version branch", imagesOnly ? "success" : "skipped"],
          [
            `Patch ${previous} ${sha} ${imagesOnly ? "full latest 101" : "images latest 100"}`,
            "success",
          ],
        ]),
    [imagesOnly ? full : images, "success"],
    [imagesOnly ? images : full, "skipped"],
  ].map(([name, conclusion]) => ({
    name,
    conclusion,
    head_sha: published.head_sha,
    status: "completed",
    completed_at: releasedAt,
  }));
  const metadata: Record<string, unknown> = {
    // Run 103 began before ours, but published after us while closeout was queued.
    [actions + "/workflows/release-oce.yml/runs"]: {
      workflow_runs: [
        rehearsal,
        published,
        { ...rehearsal, id: 103, updated_at: "2026-05-03T05:00:00Z" },
      ],
    },
    [actions + "/runs/123/attempts/1/jobs"]: {
      jobs: [
        {
          name: imagesOnly ? images : full,
          head_sha: base,
          status: "completed",
          conclusion: "success",
          completed_at: "2026-05-03T04:00:00Z",
        },
      ],
    },
    [actions + "/runs/103/attempts/1/jobs"]: {
      jobs: [
        {
          name: images,
          head_sha: base,
          status: "completed",
          conclusion: "success",
          completed_at: "2026-05-03T05:00:00Z",
        },
      ],
    },
    [actions + "/runs/102/attempts/1/jobs"]: {
      jobs: [full, images].map((name) => ({
        name,
        head_sha: base,
        status: "completed",
        conclusion: "skipped",
        completed_at: rehearsedAt,
      })),
    },
    [actions + "/runs/101/attempts/1/jobs"]: { jobs },
    [api + "/pulls/12"]: {
      number: 12,
      merged: true,
      merge_commit_sha: base,
      base: { repo: { full_name: "openclaw/openclaw-enterprise" } },
      user: { login: "release-editor" },
      title: "fix: selected change",
      body: legacy
        ? "## Release Notes\n\n<script>unsafe()</script> @team"
        : "## User Impact\n\nOperators can see active deployments.",
    },
    [api + "/pulls"]: { number: 1234, draft: false, base: { ref: "main" } },
  };
  if (legacy) {
    metadata[actions + "/runs/101/artifacts"] = {
      artifacts: [await previousReceipt(root, previous, published)],
    };
  }
  const run = ({ status = 201, token = "app-token", highlightsStatus = 0 } = {}) =>
    command(
      checkout,
      "closeout",
      {
        PATH: `${root}:${env.PATH}`,
        GH_TOKEN: "workflow-token",
        PR_TOKEN: token,
        OCE_CHANGELOG_MODEL: "release-test-model",
        CHANGELOG_OPENAI_API_KEY: highlightsStatus ? "highlights-test-key" : "",
        HIGHLIGHT_STATUS: String(highlightsStatus),
        HIGHLIGHT_REQUEST_FILE: highlights,
        PR_REQUEST_FILE: requests,
        PR_STATUS: String(status),
        GITHUB_STEP_SUMMARY: summary,
        SOURCE_SHA: source,
        RELEASE_PATCH_BASE: base,
      },
      metadata,
    );
  return { ...patch, run, summary, requests, highlights };
}

const closeoutBranch = "release-closeout-0.1.10";

test("the version PR adds one changelog commit without moving the published patch", async (t) => {
  for (const imagesOnly of [true, false]) {
    const { origin, ref, git, source, requests, summary, run, api, highlights } =
      await closeoutFixture(t, imagesOnly);
    const opened = run({ highlightsStatus: imagesOnly ? 503 : 200 });
    assert.equal(opened.status, 0, opened.stderr);
    const request = record(JSON.parse(await readFile(requests, "utf8")));
    assert.equal(request.url, "https://api.github.com" + api + "/pulls");
    assert.equal(request.head, closeoutBranch);
    assert.equal(request.base, "main");
    assert.equal(request.draft, false);
    assert.ok(text(request.body).includes(source));
    const report = await readFile(summary, "utf8");
    assert.match(report, /pull\/1234/);
    const method = imagesOnly ? /fallback/i : /AI-assisted/i;
    assert.match(report, method);
    assert.match(text(request.body), method);
    const prompt = await readFile(highlights, "utf8");
    const requestBody = record(JSON.parse(prompt));
    assert.equal(requestBody.model, "release-test-model");
    assert.equal(record(requestBody.reasoning).effort, "high");
    // The command runs from a separate release checkout. It must read the
    // reviewed rules that ship with the trusted workflow.
    const editorial = await readFile(
      ".agents/skills/oce-changelog/references/editorial.md",
      "utf8",
    );
    assert.ok(text(requestBody.instructions).includes(editorial.trim()));
    assert.match(prompt, /active deployments|selected change/i);
    assert.equal(git(origin, "rev-parse", ref), source);
    assert.equal(git(origin, "show", "-s", "--format=%P", closeoutBranch), source);
    assert.deepEqual(git(origin, "diff", "--name-only", source, closeoutBranch).split("\n"), [
      "CHANGELOG.md",
      "CHANGELOG/0.1.10.md",
      "CHANGELOG/records/0.1.10.md",
    ]);
    assert.ok(git(origin, "show", closeoutBranch + ":CHANGELOG.md").includes(source));
    const page = git(origin, "show", closeoutBranch + ":CHANGELOG/0.1.10.md");
    assert.ok(page.includes("[#12](https://github.com/openclaw/openclaw-enterprise/pull/12)"));
    assert.match(
      page,
      imagesOnly ? /Operators can see active deployments/ : /Operators can check deployment status/,
    );
    const contributions = git(origin, "show", closeoutBranch + ":CHANGELOG/records/0.1.10.md");
    assert.match(contributions, /fix: selected change/);
    assert.ok(contributions.includes("[@release-editor](https://github.com/release-editor)"));
    assert.doesNotMatch(page + contributions, /older entry|Rename package on main/);
    // A provider error may echo its key. No credential belongs in the prompt,
    // Git files, PR, summary or process logs.
    const published = git(origin, "show", closeoutBranch);
    assert.doesNotMatch(
      [prompt, published, JSON.stringify(request), report, opened.stdout, opened.stderr].join("\n"),
      /highlights-test-key|workflow-token|app-token/,
    );
  }
});

test("closeout leaves the changelog branch for manual review when the PR cannot be opened", async (t) => {
  const patch = await closeoutFixture(t, true, true);
  const { origin, ref, git, source, requests, summary, run, base } = patch;
  const head = "refs/heads/" + closeoutBranch;
  // No branch or PR may be created after the published ref has moved.
  git(origin, "update-ref", ref, base);
  assert.notEqual(run().status, 0);
  assert.equal(git(origin, "branch", "--list", closeoutBranch), "");
  git(origin, "update-ref", ref, source);
  for (const [status, token] of [
    [403, "app-token"],
    [201, ""],
  ] as const) {
    await writeFile(summary, "");
    const denied = run({ status, token });
    assert.notEqual(denied.status, 0);
    const fallback = await readFile(summary, "utf8");
    assert.ok(fallback.includes("compare/main..." + closeoutBranch), denied.stderr);
    assert.match(fallback, /Do not republish/);
    assert.match(fallback, /fallback/i);
    assert.equal(git(origin, "rev-parse", head + "^"), source);
    // The receipt identifies a release older than the publishing workflow itself.
    const fallbackPage = git(origin, "show", head + ":CHANGELOG/0.1.10.md");
    assert.match(fallbackPage, /Selected change/);
    assert.doesNotMatch(fallbackPage, /unsafe|team/);
    // Start the next failure scenario with no existing PR branch.
    git(origin, "update-ref", "-d", head);
  }
  await bumpMain(patch);
  assert.match(run().stderr, /Another version bump landed/);
  assert.equal(git(origin, "branch", "--list", closeoutBranch), "");
  assert.equal(await readFile(patch.highlights, "utf8"), "");
  assert.equal((await readFile(requests, "utf8")).trim().split("\n").length, 1);
});
