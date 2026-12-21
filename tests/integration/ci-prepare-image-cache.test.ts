import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { asRecord } from "../../packages/utils/src/index.ts";
import {
  assertStderrMatch,
  fixtureImageCommands,
  fixturePreparationMetrics,
  nodeBaseImage,
} from "../helpers/ci-prepare-fixture.ts";

const repositoryRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function object(value: unknown, label: string): Record<string, unknown> {
  const record = asRecord(value);
  assert.ok(record, `${label} must be an object`);
  return record;
}

function array(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  return value;
}

function string(value: unknown, label: string): string {
  assert.ok(typeof value === "string", `${label} must be a string`);
  return value;
}

function json(text: string): unknown {
  return JSON.parse(text);
}

const packaging = object(
  json(
    await readFile(join(repositoryRoot, "scripts/ci/test-suites/images-packaging.json"), "utf8"),
  ),
  "images-packaging",
);
const packagingEnv = object(object(packaging.prepare, "prepare").defaultEnv, "prepare.defaultEnv");
const packagingNodeBaseImage = string(packagingEnv.NODE_BASE_IMAGE, "NODE_BASE_IMAGE");

function isYamlLoader(value: unknown): value is (source: string) => unknown {
  return typeof value === "function";
}

async function readWarmWorkflow() {
  const client: unknown = createRequire(
    new URL("../../apps/controller/package.json", import.meta.url),
  )("@kubernetes/client-node");
  const { loadYaml } = object(client, "@kubernetes/client-node");
  assert.ok(isYamlLoader(loadYaml), "Kubernetes YAML loader is missing");
  const workflow = loadYaml(
    await readFile(join(repositoryRoot, ".github/workflows/ci-image-cache.yml"), "utf8"),
  );
  return object(workflow, "CI image cache workflow");
}

type DockerfileStage = {
  name: string | undefined;
  text: string;
  needs: string[];
};

type ImageCommands = Awaited<ReturnType<typeof fixtureImageCommands>>;

function assertNoBuild(calls: { args: string[] }[], label: string) {
  const builds = calls.flatMap(({ args }) =>
    args.filter((arg) => arg === "build" || arg === "buildx"),
  );
  assert.deepEqual(builds, [], label);
}

function allowMissingFile(error: unknown): undefined {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    return undefined;
  }
  throw error;
}

async function assertReadyTags(commands: ImageCommands, tags: (string | undefined)[]) {
  const { resources } = await commands.readState();
  for (const tag of tags) {
    assert.ok(tag, "missing image tag");
    const owned = resources.find(({ kind, name }) => kind === "image-tag" && name === tag);
    assert.equal(owned?.status, "ready", tag);
  }
}

async function removedTags(commands: ImageCommands) {
  return (await commands.commands())
    .filter(({ args }) => args[0] === "image" && args[1] === "rm")
    .map(({ args }) => args.at(-1))
    .sort();
}

function stageMetric(metrics: ReturnType<typeof fixturePreparationMetrics>, stage: string) {
  const [metric, ...others] = metrics.filter((record) => record.stage === stage);
  assert.ok(metric && others.length === 0, `expected one ${stage} record`);
  return metric;
}

function assertCacheExports(stderr: string, expected: { controller?: string; runtime: string }) {
  const exports = fixturePreparationMetrics(stderr, "image-cache-warm").filter(({ stage }) =>
    stage.endsWith("-cache-export"),
  );
  assert.equal(exports.length, Object.keys(expected).length, "cache export count");
  for (const [role, outcome] of Object.entries(expected)) {
    assert.equal(stageMetric(exports, `${role}-cache-export`).outcome, outcome, role);
  }
}

const concurrency = Math.min(4, 2 * availableParallelism());

describe("CI preparation", { concurrency }, () => {
  // A hosted image lane's cache inputs; the token must reach no build argument or output.
  const imageCacheEnv = {
    GITHUB_ACTIONS: "true",
    OCC_CI_IMAGE_CACHE: "1",
    ACTIONS_RUNTIME_TOKEN: "synthetic-cache-credential",
    ACTIONS_RESULTS_URL: "https://cache.example.test/",
  };

  test("image cache preparation refuses missing credentials and unmapped lanes before building", async (t) => {
    for (const [lane, env] of [
      // A cache lane without its runtime token.
      ["images-packaging", { ...imageCacheEnv, ACTIONS_RUNTIME_TOKEN: "" }],
      // A lane outside the cache map, even with credentials.
      [
        "docker-model",
        {
          ...imageCacheEnv,
          OPENAI_API_KEY: "synthetic-model-key",
          OCC_TEST_OPENAI_MODEL: "gpt-synthetic",
          NODE_BASE_IMAGE: packagingNodeBaseImage,
        },
      ],
    ] as const) {
      const commands = await fixtureImageCommands(t, "success", lane, env);
      const prepared = await commands.prepare();
      assert.equal(prepared.status, 1, lane);
      assert.match(prepared.stderr, /Image caching requires the hosted image lane/, lane);
      assert.doesNotMatch(prepared.stdout + prepared.stderr, /synthetic-cache-credential/, lane);
      assertNoBuild(await commands.commands(), lane);
      assert.deepEqual((await commands.readState()).resources, [], lane);
      await commands.cleanupSuccessfully();
    }
  });

  // Only main's warm job exports: a lane export on main could land after a newer
  // commit's warm export and replace main's cache with older layers.
  test("image-building lanes restore read-only caches, on main pushes too", async (t) => {
    const source = object(
      json(await readFile(join(repositoryRoot, "deploy/runtime/openclaw-source.json"), "utf8")),
      "OpenClaw source pin",
    );
    const commit = string(source.commit, "source commit");
    const archiveSha256 = string(source.sourceArchiveSha256, "source archive SHA-256");
    const buildTimestamp = string(source.buildTimestamp, "source build timestamp");
    for (const [lane, event, scenario] of [
      ...["pull_request", "merge_group", "workflow_dispatch", "push"].map(
        (event) => ["images-packaging", event, "success"] as const,
      ),
      ["k3d-otel", "push", "save-failed"] as const,
    ]) {
      const commands = await fixtureImageCommands(t, scenario, lane, {
        ...imageCacheEnv,
        GITHUB_EVENT_NAME: event,
        NODE_BASE_IMAGE: packagingNodeBaseImage,
        OPENAI_API_KEY: "synthetic-model-key",
        OCC_TEST_OPENAI_MODEL: "synthetic-model",
      });
      const prepared = await commands.prepare();
      if (lane === "k3d-otel") {
        // Stop at image export after both real preparation builds, before routing
        // downloads. This proves cache orchestration, not Docker or OTLP execution.
        assert.equal(prepared.status, 1, prepared.stderr);
        assert.match(prepared.stderr, /synthetic export failure/);
        await assert.rejects(() => stat(commands.githubEnv), { code: "ENOENT" });
      } else {
        assert.equal(prepared.status, 0, `${event}: ${prepared.stderr}`);
      }
      assert.equal(
        prepared.stderr
          .split("\n")
          .some((line) => line.startsWith("::notice title=k3d Model Runtime image::")),
        false,
      );
      const calls = (await commands.commands()).filter(({ args }) => args[0] === "buildx");
      const builds = calls.filter(({ args }) => args.includes("--load"));
      const metrics = fixturePreparationMetrics(prepared.stderr, lane);
      if (lane === "k3d-otel") {
        // The real preparation CLI summarizes synthetic BuildKit output without exposing it.
        assert.ok(calls.every(({ args }) => args.includes("--progress=plain")));
        // Repeated vertices count once. The cached sibling contributes only to cachedSteps.
        const records = metrics.filter(({ stage }) => stage === "image-cache");
        assert.equal(records.length, 4);
        for (const role of ["controller", "runtime"]) {
          const [probe, load] = records.filter((record) => record.role === role);
          assert.ok(probe && load, role);
          assert.deepEqual([probe.phase, load.phase], ["probe", "load"], role);
          assert.deepEqual([probe.cacheImports, load.cacheImports], [1, 0], role);
          assert.deepEqual([probe.cachedSteps, load.cachedSteps], [2, 3], role);
          assert.deepEqual([probe.openclawBuildSteps, load.openclawBuildSteps], [2, 2], role);
          assert.deepEqual([probe.openclawBuildCached, load.openclawBuildCached], [1, 2], role);
        }
        assert.doesNotMatch(
          prepared.stdout + prepared.stderr,
          /private-step|synthetic-build-command|synthetic-sibling-command|synthetic-build-output/,
        );
      }
      assert.equal(builds.length, 2, event);
      // Each build first probes for an image the engine already holds.
      assert.equal(calls.length, 4, event);
      // A fixed epoch keeps independent builds of the same layers on one image ID;
      // the probe must resolve the same ID the build would load.
      for (const { args } of calls) {
        assert.equal(args[args.indexOf("SOURCE_DATE_EPOCH=0") - 1], "--build-arg", event);
        // The cache probe and final build must select the same upstream source;
        // the controller image has no OpenClaw source build.
        const sourceArguments = args.filter((arg) => /^OPENCLAW_/.test(arg));
        assert.deepEqual(
          sourceArguments,
          args.includes("--target")
            ? []
            : [
                `OPENCLAW_COMMIT=${commit}`,
                `OPENCLAW_SOURCE_SHA256=${archiveSha256}`,
                `OPENCLAW_BUILD_TIMESTAMP=${buildTimestamp}`,
              ],
          event,
        );
      }
      assert.equal(stageMetric(metrics, "controller-image-reuse").outcome, "absent", event);
      assert.equal(stageMetric(metrics, "runtime-image-reuse").outcome, "absent", event);
      for (const { args } of builds) {
        const role = args.includes("--target") ? "controller" : "runtime";
        const cache = `type=gha,version=2,scope=oce-ci-${role}-${process.platform}-${process.arch}-v1`;
        assert.equal(args[args.indexOf("--cache-from") + 1], `${cache},timeout=60s`, event);
        assert.equal(args.includes("--cache-to"), false, event);
      }
      assert.doesNotMatch(
        JSON.stringify(calls) +
          (await readFile(commands.statePath, "utf8")) +
          (prepared.status === 0 ? await readFile(commands.githubEnv, "utf8") : "") +
          prepared.stdout +
          prepared.stderr,
        /synthetic-cache-credential/,
      );
      const cleaned = await commands.cleanup();
      assert.equal(cleaned.status, 0, `${event}: ${cleaned.stderr}`);
    }
  });

  test("hosted Podman prepares runtime layers and keeps the installer on its source path", async (t) => {
    for (const lane of ["dev-up-podman", "qa-matrix"]) {
      const commands = await fixtureImageCommands(t, "podman-success", lane, {
        GITHUB_ACTIONS: "true",
        OCC_TEST_QA_CONTAINER_ENGINE: "podman",
        OCC_TEST_QA_INSTALLATION: "compose",
      });
      const prepared = await commands.prepare();
      assert.equal(prepared.status, 0, prepared.stderr);
      const state = await commands.readState();
      const tag = state.resources.find(({ kind }) => kind === "image-tag")?.name;
      assert.ok(tag, `${lane} must own its temporary runtime tag`);
      assert.ok(state.env);
      assert.equal(state.env.OCC_TEST_QA_RUNTIME_IMAGE, undefined);
      const builds = (await commands.commands()).filter(
        ({ command, args }) => command === "podman" && args[0] === "build",
      );
      assert.equal(builds.length, 1, lane);
      const { args } = builds[0]!;
      assert.ok(args.includes(join(repositoryRoot, "deploy/runtime/Dockerfile")));
      assert.ok(args.includes(tag));
      await commands.cleanupSuccessfully();
      assert.deepEqual(await removedTags(commands), [tag]);
    }
  });

  test("hosted Podman can rebuild a missing intermediate once without accepting a missing base", async (t) => {
    for (const [scenario, attempts, succeeds] of [
      ["podman-intermediate-once", 2, true],
      ["podman-intermediate-always", 2, false],
      ["podman-base-missing", 1, false],
    ] as const) {
      const commands = await fixtureImageCommands(t, scenario, "qa-matrix", {
        GITHUB_ACTIONS: "true",
        OCC_TEST_QA_CONTAINER_ENGINE: "podman",
        OCC_TEST_QA_INSTALLATION: "compose",
      });
      const prepared = await commands.prepare();
      assert.equal(prepared.status === 0, succeeds, prepared.stderr);
      assert.match(prepared.stderr, /image not known/);
      const builds = (await commands.commands()).filter(({ args }) => args[0] === "build");
      assert.equal(builds.length, attempts, scenario);
      if (attempts === 2) {
        assert.deepEqual(builds[1]!.args, builds[0]!.args);
      }
      const tags = (await commands.readState()).resources.filter(
        ({ kind }) => kind === "image-tag",
      );
      assert.equal(tags.length, 1);
      assert.equal(tags[0]!.status === "ready", succeeds);
      await commands.cleanupSuccessfully();
      assert.deepEqual(await removedTags(commands), [tags[0]!.name]);
    }
  });

  test("installer preparation populates its builder even when the engine holds the images", async (t) => {
    for (const file of [undefined, "tests/integration/qa-matrix-real.test.mjs"]) {
      const commands = await fixtureImageCommands(t, "engine-holds-images", "qa-matrix", {
        ...imageCacheEnv,
        NODE_BASE_IMAGE: packagingNodeBaseImage,
        BUILDX_BUILDER: "owned-installer-builder",
      });
      // Full Integration selects the whole lane. It needs the same preparation as
      // a focused file while retaining whole-lane accounting and installer builds.
      const prepared = await commands.prepare(file ? ["--selected-file", file] : []);
      assert.equal(prepared.status, 0, prepared.stderr);
      const builds = (await commands.commands()).filter(({ args }) => args[0] === "buildx");
      // Tagging an engine image cannot supply this builder's layers. This proves
      // orchestration, not live cache availability or installation performance.
      assert.equal(builds.length, 2);
      assert.ok(
        builds.every(({ args }) => args.includes("--load") && args.includes("--cache-from")),
      );
      assert.ok(builds.every(({ args }) => !args.includes("--cache-to")));
      const state = await commands.readState();
      assert.equal(state.selectedFile, file, "selected installer file");
      assert.ok(state.env, "CI preparation did not publish the installer environment");
      assert.equal(state.env.BUILDX_BUILDER, "owned-installer-builder");
      assert.equal(state.env.SOURCE_DATE_EPOCH, "0");
      assert.equal(state.env.OCC_TEST_QA_RUNTIME_IMAGE, undefined);
      assert.doesNotMatch(JSON.stringify(state), /synthetic-cache-credential/);
    }
  });

  test("whole-lane source builds require their selected builder before setup", async (t) => {
    for (const [lane, view] of [
      ["qa-matrix", "default"],
      ["dev-up-k3d", "default"],
      ["openshell", "default"],
      ["openshell-policy", "full-integration"],
      ["openshell-installers", "full-integration"],
    ] as const) {
      const commands = await fixtureImageCommands(t, "engine-holds-images", lane, {
        ...imageCacheEnv,
        OCC_CI_SUITE_VIEW: view,
        NODE_BASE_IMAGE: packagingNodeBaseImage,
        CODEX_ACCESS_TOKEN: "synthetic-model-credential",
        OPENAI_API_KEY: "synthetic-model-credential",
        OCC_TEST_OPENAI_MODEL: "synthetic-model",
        // The hosted action must supply its builder for the full lane, even
        // though no individual test file was selected. Fail before tool calls.
        BUILDX_BUILDER: "",
        OCC_HELM_BIN: "/missing-helm-must-not-run",
      });
      const prepared = await commands.prepare();
      assert.equal(prepared.status, 1, lane);
      assertStderrMatch(
        prepared.stderr,
        /Installer image preparation requires its selected job builder/,
        lane,
      );
      const state = await commands.readState();
      assert.deepEqual(state.resources, []);
      await commands.cleanupSuccessfully();
    }
  });

  test("full OpenShell preparation reaches stack setup without a duplicate image warm-up", async (t) => {
    const commands = await fixtureImageCommands(t, "engine-holds-images", "openshell-policy", {
      ...imageCacheEnv,
      OCC_CI_SUITE_VIEW: "full-integration",
      NODE_BASE_IMAGE: packagingNodeBaseImage,
      CODEX_ACCESS_TOKEN: "synthetic-model-credential",
      OPENAI_API_KEY: "synthetic-model-credential",
      OCC_TEST_OPENAI_MODEL: "synthetic-model",
      BUILDX_BUILDER: "owned-installer-builder",
    });
    const root = dirname(commands.statePath);
    // Stop at the first shared-stack tool check. This exercises the valid-builder
    // path without downloading kubectl or simulating the OpenShell installation.
    await writeFile(
      join(root, "bin", "helm"),
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(join(root, "commands.jsonl"))}, JSON.stringify({ command: "helm", args: process.argv.slice(2) }) + "\\n");
process.exit(73);
`,
      { mode: 0o700 },
    );
    const prepared = await commands.prepare();
    assert.equal(prepared.status, 1);
    const calls = await commands.commands();
    assert.deepEqual(
      calls.filter(({ command }) => command === "helm").map(({ args }) => args),
      [["version", "--short"]],
    );
    // A separate installer warm-up would perform two Buildx builds here before
    // the shared stack builds the same images again.
    assertNoBuild(calls, "OpenShell");
    assert.deepEqual((await commands.readState()).resources, []);
    await commands.cleanupSuccessfully();
  });

  test("image lanes tag the engine's copy when the restored cache resolves to an image it holds", async (t) => {
    const commands = await fixtureImageCommands(t, "engine-holds-images", "images-packaging", {
      ...imageCacheEnv,
      GITHUB_EVENT_NAME: "pull_request",
    });
    const prepared = await commands.prepare();
    assert.equal(prepared.status, 0, prepared.stderr);
    const calls = (await commands.commands()).filter(({ command }) => command === "docker");
    // Both images resolve from the cache without loading any layer.
    const builds = calls.filter(({ args }) => args[0] === "buildx");
    assert.equal(builds.length, 2);
    assert.ok(builds.every(({ args }) => args.includes("--output") && !args.includes("--load")));
    const tags = calls.filter(({ args }) => args[0] === "tag");
    const images = {
      controller: "sha256:" + "d".repeat(64),
      runtime: "sha256:" + "e".repeat(64),
    };
    assert.deepEqual(tags.map(({ args }) => args[1]).sort(), Object.values(images).sort());
    await assertReadyTags(
      commands,
      tags.map(({ args }) => args[2]),
    );
    const metrics = fixturePreparationMetrics(prepared.stderr, "images-packaging");
    for (const [role, image] of Object.entries(images)) {
      const reuse = stageMetric(metrics, `${role}-image-reuse`);
      assert.equal(reuse.outcome, "reused", role);
      assert.equal(reuse.image, image, role);
    }
    assert.doesNotMatch(
      JSON.stringify(calls) + prepared.stdout + prepared.stderr,
      /synthetic-cache-credential/,
    );
    await commands.cleanupSuccessfully();
  });

  const failedProbes = { controller: "probe-failed", runtime: "probe-failed" };
  for (const { scenario, outcome, env = {} } of [
    {
      scenario: "engine-holds-different",
      outcome: { controller: "different", runtime: "different" },
    },
    {
      scenario: "engine-bad-metadata",
      outcome: { controller: "probe-failed", runtime: "unresolved" },
    },
    { scenario: "engine-inspect-failed", outcome: failedProbes },
    {
      scenario: "engine-inspect-hung",
      outcome: failedProbes,
      env: { OPENCLAW_CI_K3D_IMAGE_CHECK_TIMEOUT_MS: "3000" },
    },
    { scenario: "engine-tag-failed", outcome: failedProbes },
    // The probe's temporary directory cannot be created.
    {
      scenario: "engine-holds-images",
      outcome: failedProbes,
      env: { RUNNER_TEMP: "/nonexistent/oce-ci-prepare-runner-temp" },
    },
  ] satisfies {
    scenario: string;
    outcome: { controller: string; runtime: string };
    env?: NodeJS.ProcessEnv;
  }[]) {
    test(`image lanes build when the engine image probe cannot reuse: ${scenario} ${JSON.stringify(env)}`, async (t) => {
      const commands = await fixtureImageCommands(t, scenario, "images-packaging", {
        ...imageCacheEnv,
        GITHUB_EVENT_NAME: "pull_request",
        ...env,
      });
      const prepared = await commands.prepare();
      assert.equal(prepared.status, 0, prepared.stderr);
      const calls = (await commands.commands()).filter(({ command }) => command === "docker");
      // Both images build and load as if no probe had run.
      const builds = calls.filter(({ args }) => args[0] === "buildx" && args.includes("--load"));
      assert.equal(builds.length, 2);
      await assertReadyTags(
        commands,
        builds.map(({ args }) => args[args.indexOf("-t") + 1]),
      );
      const metrics = fixturePreparationMetrics(prepared.stderr, "images-packaging");
      for (const [role, expected] of Object.entries(outcome)) {
        assert.equal(stageMetric(metrics, `${role}-image-reuse`).outcome, expected, role);
      }
      // Only a probe that failed at the tag itself tried to tag.
      assert.equal(
        calls.filter(({ args }) => args[0] === "tag").length,
        scenario === "engine-tag-failed" ? 2 : 0,
      );
      if (scenario === "engine-bad-metadata") {
        // BuildKit must report a scalar digest before the lane can inspect a cached image.
        assert.equal(
          calls.filter(
            ({ args }) =>
              args[0] === "image" && args[1] === "inspect" && args[4]?.startsWith("sha256:"),
          ).length,
          0,
        );
      }
      for (const { args } of calls.filter(({ args }) => args.includes("--metadata-file"))) {
        const metadata = string(args[args.indexOf("--metadata-file") + 1], "probe metadata path");
        await assert.rejects(stat(dirname(metadata)), { code: "ENOENT" });
      }
      if (env.RUNNER_TEMP !== undefined) {
        // No probe build ran without a metadata directory.
        assert.equal(
          calls.filter(({ args }) => args.includes("type=image,push=false,store=false")).length,
          0,
        );
      }
      await commands.cleanupSuccessfully();
    });
  }

  // Finding 2103: a cold image build probe ran to a fixed 20 min, the build after it took 4 more
  // and the tests got 40 s. In a lane with a deadline the build keeps the reserve for the tests
  // and otherwise stops preparation with a message saying why.
  for (const { scenario, aheadMs, probes, loads, progress, outcome, title } of [
    // The probe (a full build on a cache miss) outlasts the budget: no second build starts.
    {
      scenario: "image-probe-hung",
      aheadMs: 6_000,
      probes: 1,
      loads: 0,
      progress: "#12 [openclaw-build 5/9] RUN pnpm build",
      outcome: "out-of-time",
      title: "Current runtime image cache probe timed out",
    },
    // The probe resolves an image the engine lacks, and the loading build outlasts the budget.
    {
      scenario: "image-build-hung",
      aheadMs: 10_000,
      probes: 1,
      loads: 1,
      progress: "#14 exporting to image",
      outcome: "absent",
      title: "Current runtime image build timed out",
    },
    // Nothing is left of the budget when the probe would start.
    {
      scenario: "image-out-of-time",
      aheadMs: 0,
      probes: 0,
      loads: 0,
      progress: undefined,
      outcome: "out-of-time",
      title: "Insufficient lane time to start the current runtime image cache probe",
    },
  ] as const) {
    test(`image lanes stop when the image build runs out of the lane's time: ${scenario}`, async (t) => {
      const reserveMs = 2_000;
      const lane = "images-runtime-startup-3";
      const commands = await fixtureImageCommands(t, scenario, lane, {
        ...imageCacheEnv,
        GITHUB_EVENT_NAME: "pull_request",
        OPENCLAW_CI_IMAGE_BUILD_TEST_RESERVE_MS: String(reserveMs),
        OPENCLAW_CI_COMMAND_KILL_GRACE_MS: "200",
        CI_RUNNER_DEADLINE_MS: String(Date.now() + reserveMs + aheadMs),
      });
      const started = performance.now();
      const prepared = await commands.prepare();
      assert.notEqual(prepared.status, 0, prepared.stderr);
      // Stopped by the budget, well before the hung command's own exit.
      assert.ok(performance.now() - started < 30_000);
      assertStderrMatch(
        prepared.stderr,
        /The runtime image did not finish building within this lane's time.*keeps 2 s before its deadline for the rest of preparation and its tests/,
      );
      assert.match(prepared.stdout, new RegExp(`^::error title=${title}::The runtime image `, "m"));
      const metrics = fixturePreparationMetrics(prepared.stderr, lane);
      assert.equal(stageMetric(metrics, "runtime-image-reuse").outcome, outcome);
      // Finding 2710: the stopped build's last progress names the step it was on.
      if (progress) {
        assertStderrMatch(
          prepared.stderr,
          new RegExp(
            `\\[image-build\\] the runtime image build's last output:\\n${RegExp.escape(progress)}\\n`,
          ),
        );
      } else {
        assert.doesNotMatch(prepared.stderr, /\[image-build\]/);
      }
      const calls = (await commands.commands()).filter(({ command }) => command === "docker");
      const builds = calls.filter(({ args }) => args[0] === "buildx");
      assert.equal(
        builds.filter(({ args }) => args.includes("type=image,push=false,store=false")).length,
        probes,
      );
      assert.equal(builds.filter(({ args }) => args.includes("--load")).length, loads);
      await commands.cleanupSuccessfully();
    });
  }

  const warmCacheEnv = {
    GITHUB_REPOSITORY: "openclaw/openclaw-enterprise",
    ...imageCacheEnv,
    GITHUB_REF: "refs/heads/main",
    GITHUB_EVENT_NAME: "push",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
  };
  const prCacheEnv = {
    GITHUB_REF: "refs/pull/42/merge",
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_WORKFLOW_REF:
      "openclaw/openclaw-enterprise/.github/workflows/full-integration.yml@refs/pull/42/merge",
    GITHUB_WORKFLOW_SHA: "b".repeat(40),
    GITHUB_SHA: "b".repeat(40),
  };

  async function runWarmImageCache(
    t: TestContext,
    scenario: string,
    { env = {}, args = [] }: { env?: NodeJS.ProcessEnv; args?: string[] } = {},
  ) {
    const commands = await fixtureImageCommands(t, scenario, "images-packaging", {
      ...warmCacheEnv,
      ...env,
    });
    return { commands, warmed: await commands.warmImageCache(args) };
  }

  test("the main image cache warm job builds the packaging images, then exports both caches", async (t) => {
    const { commands, warmed } = await runWarmImageCache(t, "success");
    assert.equal(warmed.status, 0, warmed.stderr);
    assert.match(
      warmed.stderr,
      /\[ci-timing\] lane=image-cache-warm phase=controller-runtime-image-build/,
    );
    // Each image's BuildKit output is printed under its own heading.
    assert.match(warmed.stderr, /^\[image-cache-warm\] controller build$/m);
    assert.match(warmed.stderr, /^\[image-cache-warm\] runtime build$/m);
    assert.match(warmed.stderr, /^\[image-cache-warm\] controller cache export$/m);
    assert.match(warmed.stderr, /^\[image-cache-warm\] runtime cache export$/m);
    const calls = await commands.commands();
    const all = calls.filter(({ args }) => args[0] === "buildx");
    // The runtime image's OpenClaw build runs alone before that image's build, which
    // reuses it: on the warm runner it cannot fit beside the bridge tests.
    const stage = all.filter(({ args }) => args.includes("openclaw-build"));
    const buildx = all.filter((call) => !stage.includes(call));
    const builds = buildx.filter(({ args }) => args.includes("--load"));
    const exports = buildx.filter(({ args }) => !args.includes("--load"));
    assert.match(warmed.stderr, /^\[image-cache-warm\] runtime openclaw-build build$/m);
    const runtimeLoad = builds.find(({ args }) => !args.includes("--target"));
    const [sourceStage] = stage;
    assert.equal(stage.length, 1);
    assert.ok(sourceStage && runtimeLoad, "expected the source stage and runtime load");
    assert.ok(all.indexOf(sourceStage) < all.indexOf(runtimeLoad));
    const runtimeTagIndex = runtimeLoad.args.indexOf("-t");
    assert.deepEqual(sourceStage.args, [
      "buildx",
      "build",
      "--output",
      "type=cacheonly",
      "--target",
      "openclaw-build",
      ...runtimeLoad.args.slice(3, runtimeTagIndex),
      ...runtimeLoad.args.slice(runtimeTagIndex + 2),
    ]);
    assert.deepEqual(
      builds.map(({ args }) => (args.includes("--target") ? "controller" : "runtime")).sort(),
      ["controller", "runtime"],
    );
    assert.equal(exports.length, 2);
    for (const build of builds) {
      const { args } = build;
      const role = args.includes("--target") ? "controller" : "runtime";
      const cache = `type=gha,version=2,scope=oce-ci-${role}-${process.platform}-${process.arch}-v1`;
      assert.deepEqual(args.slice(0, 3), ["buildx", "build", "--load"]);
      // The lane's restore keys, no export in the build that loads the image, and
      // plain progress so the log shows each step's cache result.
      assert.equal(args[args.indexOf("--cache-from") + 1], `${cache},timeout=60s`);
      assert.equal(args.includes("--cache-to"), false);
      assert.ok(args.includes("--progress=plain"));
      if (role === "controller") {
        assert.ok(args.includes(`NODE_BASE_IMAGE=${packagingNodeBaseImage}`));
      }
      // Each image's export repeats its build without loading or tagging, after it.
      const tag = args.indexOf("-t");
      const exported = exports.find(
        ({ args: other }) => other.includes("--target") === (role === "controller"),
      );
      assert.ok(exported, `missing ${role} cache export`);
      assert.deepEqual(exported.args, [
        "buildx",
        "build",
        "--output",
        "type=cacheonly",
        "--cache-to",
        `${cache},mode=max,timeout=10m`,
        ...args.slice(3, tag),
        ...args.slice(tag + 2),
      ]);
      assert.ok(buildx.indexOf(exported) > buildx.indexOf(build), role);
    }
    assertCacheExports(warmed.stderr, { controller: "exported", runtime: "exported" });
    assert.doesNotMatch(warmed.stdout, /::warning/);
    const state = await readFile(commands.statePath, "utf8");
    assert.equal(object(json(state), "warm preparation state").lane, "images-packaging");
    assert.doesNotMatch(
      JSON.stringify(calls) + state + warmed.stdout + warmed.stderr,
      /synthetic-cache-credential/,
    );
    // The runtime image stays tagged under a local name that cleanup does not own and that
    // names its ID, so the runners' shared image cache keeps main's image for the image lanes.
    const kept = `localhost/openclaw-ci-main/runtime:${"b".repeat(12)}`;
    const tagged = calls.findIndex(({ args }) => args[0] === "tag" && args[2] === kept);
    const loaded = calls.indexOf(runtimeLoad);
    assert.ok(loaded >= 0 && tagged > loaded);
    const runtimeTag = string(calls[tagged]?.args[1], "runtime tag");
    assert.match(runtimeTag, /^localhost\/openclaw-ci-image-[a-z0-9-]+\/runtime:local$/);
    assert.match(
      warmed.stderr,
      new RegExp(`"stage":"runtime-image-kept","image":"sha256:${"b".repeat(64)}","tag":"${kept}"`),
    );
    assert.doesNotMatch(state, /openclaw-ci-main/);
    await commands.cleanupSuccessfully();
    const controllerBuild = builds.find(({ args }) => args.includes("--target"));
    const controllerTag = string(controllerBuild?.args.at(-2), "controller tag");
    assert.deepEqual(await removedTags(commands), [controllerTag, runtimeTag].sort());
  });

  test("the image cache warm job prints a failed build's output and fails", async (t) => {
    const { commands, warmed } = await runWarmImageCache(t, "controller-build-failed");
    assert.notEqual(warmed.status, 0);
    assert.match(
      warmed.stderr,
      /^\[image-cache-warm\] controller build\n#7 \[runtime 3\/9\] synthetic controller step$/m,
    );
    // Cleanup can start only after the runtime build and export have finished.
    assertCacheExports(warmed.stderr, { runtime: "exported" });
    assert.doesNotMatch(warmed.stderr, /"stage":"runtime-image-kept"/);
    assert.equal((await commands.commands()).filter(({ args }) => args[0] === "tag").length, 0);
    assert.doesNotMatch(warmed.stdout + warmed.stderr, /synthetic-cache-credential/);
    await commands.cleanupSuccessfully();
  });

  const exportTimeout = {
    OPENCLAW_CI_IMAGE_CACHE_EXPORT_TIMEOUT_MS: "5000",
    OPENCLAW_CI_COMMAND_KILL_GRACE_MS: "500",
  };

  const hungExport = ["controller-cache-export-hung", "timed-out"] as const;
  const failedExport = ["controller-cache-export-failed", "failed"] as const;

  // A stalled upload once outlived BuildKit's own timeout=10m by 7 minutes, until
  // the build's 20-minute limit failed the job after the image had built (finding 1219).
  for (const [scenario, outcome] of [hungExport, failedExport]) {
    test(`a warm cache export that cannot finish only warns: ${scenario}`, async (t) => {
      const { commands, warmed } = await runWarmImageCache(t, scenario, { env: exportTimeout });
      assert.equal(warmed.status, 0, warmed.stderr);
      assertCacheExports(warmed.stderr, { controller: outcome, runtime: "exported" });
      assert.match(
        warmed.stdout,
        new RegExp(
          `^::warning title=Image cache export::The controller image built, but its cache export ${
            outcome === "timed-out" ? "did not finish within 5000 ms" : "failed"
          }; `,
          "m",
        ),
      );
      if (outcome === "failed") {
        assert.match(
          warmed.stderr,
          /^\[image-cache-warm\] controller cache export\n#52 exporting to GitHub Actions Cache$/m,
        );
      }
      // Both images stay built, and main's runtime image is still kept.
      const state = await commands.readState();
      const tags = state.resources.filter(({ kind }) => kind === "image-tag");
      assert.deepEqual(
        tags.map(({ status }) => status),
        ["ready", "ready"],
      );
      assert.match(warmed.stderr, /"stage":"runtime-image-kept"/);
      assert.doesNotMatch(warmed.stdout + warmed.stderr, /synthetic-cache-credential/);
      await commands.cleanupSuccessfully();
    });
  }

  for (const [scenario, outcome] of [["success", "exported"], failedExport, hungExport] as const) {
    test(`required warm exports settle before admission and cleanup: ${scenario}`, async (t) => {
      const { commands, warmed } = await runWarmImageCache(t, scenario, {
        env: exportTimeout,
        args: ["--require-cache-export", "--node-base-image", nodeBaseImage],
      });
      assert.equal(warmed.status === 0, outcome === "exported", warmed.stderr);
      // Even a failed controller export settles its sibling before the owner returns.
      assertCacheExports(warmed.stderr, { controller: outcome, runtime: "exported" });
      const calls = await commands.commands();
      const controller = calls.find(
        ({ args }) => args.includes("--load") && args.includes("runtime"),
      );
      assert.ok(controller, "missing controller load");
      assert.ok(controller.args.includes(`NODE_BASE_IMAGE=${nodeBaseImage}`));
      if (outcome !== "exported") {
        assert.doesNotMatch(warmed.stderr, /"stage":"runtime-image-kept"/);
      }
      assert.doesNotMatch(warmed.stdout + warmed.stderr, /synthetic-cache-credential/);
      await commands.cleanupSuccessfully();
    });
  }

  test("the strict warmer shell validates before setup and refuses a failed runtime export", async (t) => {
    const workflow = await readWarmWorkflow();
    const warm = object(object(workflow.jobs, "jobs").warm, "jobs.warm");
    const steps = array(warm.steps, "jobs.warm.steps").map((step) => object(step, "warm step"));
    const validate = steps.find((step) => step.name === "Validate required cache input");
    const exportStep = steps.find((step) => step.id === "export");
    const cleanup = steps.find((step) => step.name === "Cleanup");
    assert.ok(validate && exportStep && cleanup, "missing warm workflow shell steps");
    const validationShell = string(validate.run, "validation shell");
    const exportShell = string(exportStep.run, "export shell");
    const cleanupShell = string(cleanup.run, "cleanup shell");
    const validateEnv = object(validate.env, "validation environment");
    const exportEnv = object(exportStep.env, "export environment");
    assert.equal(validate.if, "${{ inputs.require-export }}");
    assert.equal(
      string(validateEnv.CACHE_NODE_BASE_IMAGE, "validation Node base image input"),
      "${{ inputs.node-base-image }}",
    );
    assert.ok(
      steps.indexOf(validate) <
        steps.findIndex(
          ({ uses }) => typeof uses === "string" && uses.startsWith("docker/setup-buildx-action@"),
        ),
    );
    assert.equal(
      string(exportEnv.REQUIRE_CACHE_EXPORT, "required export input"),
      "${{ inputs.require-export }}",
    );
    assert.equal(
      string(exportEnv.CACHE_NODE_BASE_IMAGE, "export Node base image input"),
      "${{ inputs.node-base-image }}",
    );
    assert.equal(cleanup.if, "always()");
    const commands = await fixtureImageCommands(t, "success", "images-packaging", warmCacheEnv);
    const root = dirname(commands.statePath);
    const output = join(root, "output");
    const env = {
      REQUIRE_CACHE_EXPORT: "true",
      CACHE_NODE_BASE_IMAGE: nodeBaseImage,
      GITHUB_SHA: "b".repeat(40),
      GITHUB_OUTPUT: output,
    };
    // Run the checked-in validation and export shell, not a reconstructed invocation.
    for (const invalid of ["", "node:24-bookworm", nodeBaseImage.replace("node:24-", "node:22-")]) {
      const result = await commands.runShell(validationShell, {
        ...env,
        CACHE_NODE_BASE_IMAGE: invalid,
      });
      assert.notEqual(result.status, 0, result.stderr);
    }
    await assert.rejects(stat(join(root, "commands.jsonl")), { code: "ENOENT" });
    assert.equal((await commands.runShell(validationShell, env)).status, 0);
    for (const [scenario, pr] of [
      ["runtime-cache-export-failed", false],
      ["warm-runtime-tag-failed", false],
      ["success", false],
      ["runtime-cache-export-failed", true],
      ["success", true],
    ] as const) {
      const run = await fixtureImageCommands(t, scenario, "images-packaging", {
        ...warmCacheEnv,
        ...(pr ? prCacheEnv : {}),
      });
      const runRoot = dirname(run.statePath);
      const runOutput = join(runRoot, "output");
      const runEnv = { ...env, GITHUB_OUTPUT: runOutput };
      const warmed = await run.runShell(exportShell, runEnv);
      assert.equal(warmed.status === 0, scenario === "success", warmed.stderr);
      const runtimeFailed = scenario === "runtime-cache-export-failed";
      assertCacheExports(warmed.stderr, {
        controller: "exported",
        runtime: runtimeFailed ? "failed" : "exported",
      });
      const tagged = (await run.commands()).some(({ args }) => args[0] === "tag");
      // PRs must remove both owned tags without retaining an image in main's store.
      assert.equal(tagged, !pr && !runtimeFailed);
      // On main, failure to retain the runtime image also blocks the consumer.
      assert.equal(
        /"stage":"runtime-image-kept"/.test(warmed.stderr),
        !pr && scenario === "success",
      );
      if (scenario === "success") {
        assert.equal(await readFile(runOutput, "utf8"), `source-sha=${runEnv.GITHUB_SHA}\n`);
      } else {
        await assert.rejects(stat(runOutput), { code: "ENOENT" });
      }

      const workflowState = join(runRoot, "state/image-cache-warm.json");
      const state = object(json(await readFile(workflowState, "utf8")), "workflow warm state");
      const ownedTags = array(state.resources, "warm preparation resources")
        .map((resource) => object(resource, "warm preparation resource"))
        .filter(({ kind }) => kind === "image-tag")
        .map(({ name }) => string(name, "owned image tag"))
        .sort();
      assert.equal(ownedTags.length, 2);
      const cleaned = await run.runShell(cleanupShell, runEnv);
      assert.equal(cleaned.status, 0, cleaned.stderr);
      assert.deepEqual(await removedTags(run), ownedTags);
      await assert.rejects(stat(workflowState), { code: "ENOENT" });
      assert.doesNotMatch(
        warmed.stdout + warmed.stderr + cleaned.stdout + cleaned.stderr,
        /synthetic-cache-credential/,
      );
    }
  });

  // The schedule retries a store commit that lost to other jobs' commits (finding 1340).
  test("a scheduled run on main warms the image cache and keeps main's runtime image", async (t) => {
    const { commands, warmed } = await runWarmImageCache(t, "success", {
      env: { GITHUB_EVENT_NAME: "schedule" },
    });
    assert.equal(warmed.status, 0, warmed.stderr);
    assert.match(warmed.stderr, /"stage":"runtime-image-kept"/);
    await commands.cleanupSuccessfully();
  });

  test("the image cache warm job refuses refs other than main and lane arguments before building", async (t) => {
    const unsupportedRun = /Expected a main build or required Full Integration PR export/;
    const immutableBase = /NODE_BASE_IMAGE must be an immutable/;
    const invalidRun = /Image CI state requires a valid run ID and attempt/;
    for (const [label, env, args, error] of [
      ["pull request without a required export", prCacheEnv, [], unsupportedRun],
      [
        "pull request with a different workflow",
        {
          ...prCacheEnv,
          GITHUB_WORKFLOW_REF: prCacheEnv.GITHUB_WORKFLOW_REF.replace("full-integration", "ci"),
        },
        ["--require-cache-export", "--node-base-image", nodeBaseImage],
        unsupportedRun,
      ],
      [
        "pull request with a stale merge",
        { ...prCacheEnv, GITHUB_SHA: "a".repeat(40) },
        ["--require-cache-export", "--node-base-image", nodeBaseImage],
        unsupportedRun,
      ],
      [
        "branch dispatch",
        { GITHUB_REF: "refs/heads/feature", GITHUB_EVENT_NAME: "workflow_dispatch" },
        [],
        unsupportedRun,
      ],
      [
        "branch schedule",
        { GITHUB_REF: "refs/heads/feature", GITHUB_EVENT_NAME: "schedule" },
        [],
        unsupportedRun,
      ],
      ["merge queue on main", { GITHUB_EVENT_NAME: "merge_group" }, [], unsupportedRun],
      ["required export without protected base", {}, ["--require-cache-export"], immutableBase],
      [
        "required export outside canonical repository",
        { GITHUB_REPOSITORY: "other/repository" },
        ["--require-cache-export", "--node-base-image", packagingNodeBaseImage],
        /Required cache exports run only in the canonical repository/,
      ],
      [
        "required export with mutable base",
        {},
        ["--require-cache-export", "--node-base-image", "node:24-bookworm"],
        immutableBase,
      ],
      ["Boolean value", {}, ["--require-cache-export", "true"], /Unexpected argument 'true'/],
      ["false value", {}, ["--require-cache-export", "false"], /Unexpected argument 'false'/],
      ["equals value", {}, ["--require-cache-export=true"], /does not take an argument/],
      ["selected file", {}, ["--selected-file", "anything"], /Unknown option/],
      ["empty selected file", {}, ["--selected-file", ""], /Unknown option/],
      ["lane argument", {}, ["--lane", "images-packaging"], /Unknown option '--lane'/],
      [
        "missing credentials",
        { ACTIONS_RUNTIME_TOKEN: "" },
        [],
        /Image caching requires the hosted image lane/,
      ],
      ["malformed run ID", { GITHUB_RUN_ID: "0" }, [], invalidRun],
      ["malformed run attempt", { GITHUB_RUN_ATTEMPT: "01" }, [], invalidRun],
    ] satisfies [string, NodeJS.ProcessEnv, string[], RegExp][]) {
      const { commands, warmed } = await runWarmImageCache(t, "success", { env, args });
      assert.equal(warmed.status, 1, label);
      assert.match(warmed.stderr, error, label);
      assert.doesNotMatch(warmed.stdout + warmed.stderr, /synthetic-cache-credential/, label);
      // Early refusals can precede both the first command and the preparation journal.
      assertNoBuild((await commands.commands().catch(allowMissingFile)) ?? [], label);
      const state = await commands.readState().catch(allowMissingFile);
      if (state) {
        assert.deepEqual(state.resources, [], label);
        await commands.cleanupSuccessfully();
      }
    }
  });

  test("warm-only arguments cannot silently change lane preparation", async (t) => {
    const commands = await fixtureImageCommands(t, "success", "images-packaging", warmCacheEnv);
    for (const args of [
      ["--warm-image-cache"],
      ["--require-cache-export"],
      ["--node-base-image", nodeBaseImage],
      ["--node-base-image", ""],
    ]) {
      const result = await commands.prepare(args);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /warming uses scripts\/ci\/warm-image-cache\.ts/);
    }
    await assert.rejects(stat(commands.statePath), { code: "ENOENT" });
  });

  test("the image cache warm workflow runs for every change to an image build input", async () => {
    const workflow = await readWarmWorkflow();
    const triggers = object(workflow.on, "on");
    const push = object(triggers.push, "on.push");
    const paths = array(push.paths, "on.push.paths").map((path) => string(path, "push path"));
    assert.deepEqual(push.branches, ["main"]);
    assert.ok(
      array(triggers.schedule, "on.schedule").length > 0,
      "the warm job retries on a schedule",
    );
    assert.equal(object(workflow.concurrency, "concurrency")["cancel-in-progress"], false);
    assert.deepEqual(workflow.permissions, { contents: "read" });
    const patterns = paths.map(
      (path) =>
        new RegExp(
          `^${path
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replaceAll("**", "\u0000")
            .replaceAll("*", "[^/]*")
            .replaceAll("\u0000", ".*")}$`,
        ),
    );
    const covered = (path: string) => patterns.some((pattern) => pattern.test(path));
    const sources: string[] = [];
    // CI builds the controller's runtime target and the runtime Dockerfile's last
    // stage; only stages those reach are build inputs.
    for (const [dockerfile, target] of [
      ["Dockerfile", "runtime"],
      ["deploy/runtime/Dockerfile", undefined],
    ] as const) {
      const stages = (await readFile(join(repositoryRoot, dockerfile), "utf8"))
        .split(/^(?=FROM\s)/m)
        .slice(1)
        .map((text) => {
          const from = text.match(/^FROM\s+(\S+)(?:\s+AS\s+(\S+))?/i);
          assert.ok(from?.[1], `invalid FROM in ${dockerfile}`);
          const [, base, name] = from;
          const needs = [base];
          for (const [, stage] of text.matchAll(/(?:--from=|,from=)([^\s,]+)/g)) {
            assert.ok(stage, `missing source stage in ${dockerfile}`);
            needs.push(stage);
          }
          return { name, text, needs };
        });
      const reached = new Set<DockerfileStage>();
      const visit = (stage: DockerfileStage | undefined) => {
        if (stage && !reached.has(stage)) {
          reached.add(stage);
          stage.needs.forEach((name) => visit(stages.find((candidate) => candidate.name === name)));
        }
      };
      visit(target ? stages.find(({ name }) => name === target) : stages.at(-1));
      assert.ok(reached.size > 1, `${dockerfile} stages parsed`);
      const text = stages
        .filter((stage) => reached.has(stage))
        .map((stage) => stage.text)
        .join("");
      sources.push(dockerfile);
      for (const [, line] of text.matchAll(/^\s*COPY\s+(.+)$/gm)) {
        assert.ok(line, `missing COPY arguments in ${dockerfile}`);
        const words = line.trim().split(/\s+/);
        if (words.some((word) => word.startsWith("--from="))) {
          continue;
        }
        sources.push(...words.filter((word) => !word.startsWith("--")).slice(0, -1));
      }
      for (const [, options] of text.matchAll(/--mount=(\S*type=bind\S*)/g)) {
        assert.ok(options, `missing bind mount options in ${dockerfile}`);
        const fields = new Map(
          options.split(",").map((field) => {
            const [key, value] = field.split("=");
            return [key, value] as const;
          }),
        );
        if (!fields.get("from")) {
          const source = fields.get("source");
          assert.ok(source, `missing bind mount source in ${dockerfile}`);
          sources.push(source);
        }
      }
    }
    assert.ok(sources.length > 30, "both Dockerfiles parsed");
    // A COPY glob or directory is covered when a path inside it is.
    const uncovered = sources.filter((source) => {
      const [literal = ""] = source.split(/[*?[]/);
      return !covered(literal) && !covered(`${literal.replace(/\/$/, "")}/x`);
    });
    assert.deepEqual(uncovered, []);
    for (const input of [
      ".dockerignore",
      "scripts/ci/prepare.ts",
      "scripts/ci/warm-image-cache.ts",
      "scripts/ci/image-build-cache.ts",
      "scripts/ci/fixture-support-images.ts",
      "scripts/ci/test-suites.ts",
      "scripts/ci/openshell-full-integration.ts",
      "scripts/ci/resource-names.ts",
      "scripts/ci/test-suites/images-packaging.json",
      ".github/workflows/ci-image-cache.yml",
    ]) {
      assert.ok(covered(input), input);
    }
  });
});
