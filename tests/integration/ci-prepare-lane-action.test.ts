import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { fixture } from "../helpers/ci-prepare-fixture.ts";
import {
  readLaneAction,
  readWorkflow,
  workflowCondition,
} from "./full-integration-workflow-fixture.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

test("selected certificate source build checks resources before material setup", async () => {
  const steps = await readLaneAction();
  const guard = steps.findIndex((step) => step.id === "certificate-source-resources");
  assert.ok(guard > steps.findIndex((step) => step.id === "image-mode"));
  for (const id of ["pnpm-store", "builder", "setup-ci-tools", "prepare-lane"]) {
    assert.ok(guard < steps.findIndex((step) => step.id === id), `Resource guard precedes ${id}`);
  }
  const step = steps[guard];
  assert.ok(step && typeof step.run === "string");
  assert.equal(step["continue-on-error"], undefined);
  assert.match(step.run, /repository-platform-headroom\.ts certificate-source-build consume-setup/);
  const prepare = steps.find((item) => item.id === "prepare-lane");
  assert.ok(prepare && typeof prepare.env === "object" && prepare.env !== null);
  assert.equal(
    (prepare.env as Record<string, unknown>).OPENCLAW_CI_IMAGE_BUILD_TEST_RESERVE_MS,
    "${{ steps.certificate-source-resources.outcome == 'success' && '3600000' || '' }}",
  );
  const workflow = await readWorkflow("qa-advisory");
  const qaSteps = workflow.jobs.qa?.steps ?? [];
  const first = qaSteps.findIndex(
    (item) => item.name === "Admit selected source-build resources before credentials",
  );
  assert.ok(
    first >= 0 &&
      first < qaSteps.findIndex((item) => item.name === "Materialize selected QA credentials"),
  );
  assert.match(String(qaSteps[first]?.run), /certificate-source-build before-setup/);
  const env = {
    OCC_TEST_QA_INSTALLATION: "kubernetes",
    OCC_TEST_QA_PRESET: "Codex",
    OCC_TEST_QA_SCENARIOS: "private-gateway-certificate",
    OCC_TEST_QA_SOURCE_SHA: "working-tree",
  };
  const selection = {
    inputs: { lane: "qa-matrix" },
    steps: { "image-mode": { outputs: { "source-build": "true" } } },
    env,
  };
  assert.equal(workflowCondition(step.if, selection), true);
  for (const changed of [
    { OCC_TEST_QA_INSTALLATION: "compose" },
    { OCC_TEST_QA_PRESET: "OpenClaw" },
    { OCC_TEST_QA_SCENARIOS: "all" },
    { OCC_TEST_QA_SOURCE_SHA: "a".repeat(40) },
  ]) {
    assert.equal(workflowCondition(step.if, { ...selection, env: { ...env, ...changed } }), false);
  }
});

test("certificate resource policy counts physical copies and refuses incomplete fit", async () => {
  const { certificateSourceBuildPolicy: policy, evaluateCertificateSourceBuild: evaluate } =
    await import("../../scripts/ci/hosted-source-build-resources.ts");
  const fs = {
    id: "root-device",
    availableBytes: 256 * 1024 ** 3,
    availableInodes: 8_000_000,
    capacityBytes: 512 * 1024 ** 3,
    capacityInodes: 16_000_000,
  };
  const roots = Object.fromEntries(
    policy.allocations.map(({ root }) => [root, { ...fs }]),
  ) as import("../../scripts/ci/hosted-source-build-resources.ts").HostedResourceSnapshot["roots"];
  const source = {
    source: "a".repeat(40),
    tree: "b".repeat(40),
    inputs: "c".repeat(64),
    server: "server",
    builder: "default",
  };
  const actual = {
    ...source,
    roots,
    memoryAvailable: 32 * 1024 ** 3,
    cpusAvailable: 8,
    remainingMs: 6_900_000,
  };
  const result = evaluate("before-setup", actual, source);
  assert.equal(result.filesystems.length, 1);
  assert.equal(
    result.filesystems[0]?.bytes,
    policy.allocations.reduce((sum, term) => sum + term.bytes, 0),
  );
  assert.equal(result.filesystems[0]?.allocations.length, policy.allocations.length);
  assert.equal(policy.cacheCreditBytes, 0);
  const build = evaluate("before-build", actual, source);
  assert.equal(
    result.filesystems[0]!.bytes - build.filesystems[0]!.bytes,
    policy.allocations
      .filter((term) => "setupOnly" in term && term.setupOnly)
      .reduce((sum, term) => sum + term.bytes, 0),
  );
  for (const key of ["source", "tree", "inputs", "server"] as const) {
    assert.throws(
      () => evaluate("before-build", { ...actual, [key]: "wrong" }, source),
      /Changed hosted/,
    );
  }
  assert.throws(
    () =>
      evaluate(
        "before-setup",
        {
          ...actual,
          roots: {
            ...roots,
            temporary: { ...fs, id: "small-device", availableBytes: 1 },
          },
        },
        source,
      ),
    /Insufficient bytes on small-device/,
  );
  assert.throws(
    () =>
      evaluate(
        "before-setup",
        { ...actual, roots: { ...roots, buildkit: { ...fs, availableInodes: 1 } } },
        source,
      ),
    /Insufficient inodes/,
  );
  for (const key of ["memoryAvailable", "cpusAvailable", "remainingMs"] as const) {
    for (const value of [NaN, Infinity, -1, 0]) {
      assert.throws(
        () => evaluate("before-build", { ...actual, [key]: value }, source),
        /Unknown|Insufficient/,
      );
    }
  }
  assert.throws(
    () =>
      evaluate(
        "before-setup",
        { ...actual, roots: { ...roots, docker: { ...fs, availableBytes: NaN } } },
        source,
      ),
    /Unknown filesystem bytes/,
  );
});

test("headroom subprocess failures preserve safe identity and enforce bounds", async () => {
  const { executeHeadroomCommand: execute } =
    await import("../../scripts/ci/repository-platform-headroom.ts");
  const secret = "private-subprocess-content-7f80d2";
  const digest = (command: string, args: string[]) =>
    createHash("sha256")
      .update(JSON.stringify([command, ...args]))
      .digest("hex");
  async function failure(
    command: string,
    args: string[],
    reason: string,
    timeout = 10_000,
    consume?: (bytes: number) => void,
  ) {
    let actual:
      import("../../scripts/ci/repository-platform-headroom.ts").HeadroomCommandError | undefined;
    await assert.rejects(execute(command, args, timeout, consume), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.stack ?? "", new RegExp(secret));
      actual = error as typeof actual;
      assert.ok(actual);
      assert.equal(actual.name, "HeadroomCommandError");
      assert.equal(actual.details.argvSha256, digest(command, args));
      assert.equal(actual.details.reason, reason);
      assert.doesNotMatch(JSON.stringify(actual), new RegExp(secret));
      return true;
    });
    assert.ok(actual);
    return actual.details;
  }
  const args = [
    "-e",
    `process.stdout.write('${secret}');process.stderr.write('${secret}');process.exitCode=23`,
  ];
  const exited = await failure(process.execPath, args, "exit");
  assert.equal(exited.exitCode, 23);
  assert.equal(exited.signal, null);
  assert.equal(exited.stdoutBytes, Buffer.byteLength(secret));
  assert.equal(exited.stderrBytes, Buffer.byteLength(secret));
  const gitArgs = ["-C", `/nonexistent-${secret}`, "rev-parse", "HEAD"];
  const git = await failure("git", gitArgs, "exit");
  assert.equal(git.operation, "git-rev-parse");
  assert.equal(git.exitCode, 128);
  const missing = await failure(`/nonexistent-${secret}`, [], "spawn");
  assert.equal(missing.spawnCode, "ENOENT");
  assert.equal(missing.operation, "unclassified");
  const signaled = await failure(
    process.execPath,
    ["-e", "process.kill(process.pid,'SIGTERM')"],
    "signal",
  );
  assert.equal(signaled.signal, "SIGTERM");
  assert.equal(signaled.exitCode, null);
  const timedOut = await failure(
    process.execPath,
    ["-e", "setInterval(()=>{},1000)"],
    "deadline",
    200,
  );
  assert.equal(timedOut.signal, "SIGKILL");
  const output = await failure(
    process.execPath,
    ["-e", "process.stdout.write('x'.repeat(3*1024*1024))"],
    "output-limit",
  );
  assert.ok(output.stdoutBytes > 2 * 1024 * 1024);
  const aggregate = await failure(
    process.execPath,
    ["-e", `process.stderr.write('${secret}')`],
    "aggregate-output-limit",
    10_000,
    () => {
      throw new Error(secret);
    },
  );
  assert.equal(aggregate.stderrBytes, Buffer.byteLength(secret));
  let consumed = 0;
  assert.equal(
    await execute(
      process.execPath,
      ["-e", `process.stdout.write('ordinary-result');process.stderr.write('${secret}')`],
      10_000,
      (bytes) => {
        consumed += bytes;
      },
    ),
    "ordinary-result",
  );
  assert.equal(consumed, Buffer.byteLength("ordinary-result" + secret));
});

test("selected builder cache refusals retain zero credit without hiding command failures", async () => {
  const { observeSelectedBuildxCache: observe, certificateSourceBuildPolicy: policy } =
    await import("../../scripts/ci/hosted-source-build-resources.ts");
  const { executeHeadroomCommand: execute, HeadroomCommandError } =
    await import("../../scripts/ci/repository-platform-headroom.ts");
  const digest = (argv: string[]) =>
    createHash("sha256").update(JSON.stringify(argv)).digest("hex");
  const secret = "private-cache-diagnostic-8a93";
  let exited: InstanceType<typeof HeadroomCommandError> | undefined;
  await assert.rejects(
    execute(
      process.execPath,
      ["-e", `process.stderr.write('${secret}');process.exit(125)`],
      10_000,
    ),
    (error: unknown) => {
      assert.ok(error instanceof HeadroomCommandError);
      exited = error;
      return true;
    },
  );
  assert.ok(exited);
  assert.equal(exited.details.exitCode, 125);
  const exitDetails = exited.details;
  // The real bounded child supplies the failure protocol. This source-only
  // test binds it to the selected Docker argv without invoking a builder.
  const failure = (args: string[], changed: Partial<typeof exitDetails> = {}) =>
    new HeadroomCommandError({
      ...exitDetails,
      operation: "docker-buildx-du",
      argvSha256: digest(["docker", ...args]),
      ...changed,
    });
  for (const builder of ["default", "selected-builder_2"]) {
    const argv = ["docker", "buildx", "du", "--builder", builder];
    let calls = 0;
    const unavailable = await observe(builder, async (name, args) => {
      calls++;
      assert.deepEqual([name, ...args], argv);
      throw failure(args);
    });
    assert.equal(calls, 1);
    assert.deepEqual(unavailable, {
      status: "unavailable",
      argvSha256: digest(argv),
      reason: "command-exit",
      exitCode: 125,
      stdoutBytes: 0,
      stderrBytes: Buffer.byteLength(secret),
      creditBytes: 0,
    });
    assert.doesNotMatch(JSON.stringify(unavailable), new RegExp(secret));
    const body = "ID SIZE\nselected-record 1.5GB\n";
    const captured = await observe(builder, async (name, args) => {
      assert.deepEqual([name, ...args], argv);
      return execute(
        process.execPath,
        ["-e", `process.stdout.write(${JSON.stringify(body)})`],
        10_000,
      );
    });
    assert.deepEqual(captured, {
      status: "captured",
      argvSha256: digest(argv),
      sha256: createHash("sha256").update(body).digest("hex"),
      creditBytes: 0,
    });
  }
  assert.equal(policy.cacheCreditBytes, 0);
  for (const changed of [
    { operation: "docker-info" },
    { argvSha256: "a".repeat(64) },
    { reason: "deadline" },
    { reason: "output-limit" },
    { reason: "aggregate-output-limit" },
    { reason: "spawn", spawnCode: "ENOENT" },
    { reason: "signal", signal: "SIGTERM" },
    { exitCode: 0 },
    { stdoutBytes: NaN },
  ] satisfies Partial<typeof exitDetails>[]) {
    await assert.rejects(
      observe("default", async (_name, args) => {
        throw failure(args, changed);
      }),
      "stdoutBytes" in changed
        ? { name: "AssertionError", message: /Unknown cache observation stdout bytes/ }
        : { name: "HeadroomCommandError" },
    );
  }
  await assert.rejects(
    observe("default", async () => {
      throw new Error(secret);
    }),
    new RegExp(secret),
  );
  let invalidCalls = 0;
  await assert.rejects(
    observe("../other", async () => {
      invalidCalls++;
      return "";
    }),
    /Invalid selected builder/,
  );
  assert.equal(invalidCalls, 0);
});

function runShell(command: string, env: NodeJS.ProcessEnv) {
  return spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", command], {
    cwd: repositoryRoot,
    env: { ...process.env, ...env },
    encoding: "utf8",
  });
}

test("pnpm setup rejects affected declared and resolved managers", async (t) => {
  const root = await fixture(t);
  const manifest = join(root, "package.json");
  const output = join(root, "outputs");
  const calls = join(root, "corepack-calls");
  await writeFile(manifest, JSON.stringify({ packageManager: "pnpm@12.9.0" }));
  const steps = await readLaneAction("setup-pnpm-store-cache");
  const setup = steps.find((step) => step.name === "Setup pnpm from packageManager");
  const record = steps.find((step) => step.id === "pnpm-version");
  assert.ok(typeof setup?.run === "string");
  assert.ok(typeof record?.run === "string");
  const env = {
    GITHUB_ACTION_PATH: join(repositoryRoot, ".github/actions/setup-pnpm-store-cache"),
    PACKAGE_MANAGER_FILE: manifest,
    PROJECT_DIR: root,
    GITHUB_OUTPUT: output,
    GITHUB_ENV: join(root, "env"),
    GITHUB_PATH: join(root, "path"),
    COREPACK_CALLS: calls,
  };
  const declared = runShell(`corepack() { echo called >> "$COREPACK_CALLS"; }\n${setup.run}`, env);
  assert.equal(declared.status, 1, declared.stderr);
  assert.match(declared.stderr, /CVE-2026-145650/);
  await assert.rejects(stat(calls), { code: "ENOENT" });
  for (const [version, status] of [
    ["12.9.0", 1],
    ["11.15.1", 0],
  ] as const) {
    await writeFile(output, "");
    const resolved = runShell(`pnpm() { printf '%s\\n' '${version}'; }\n${record.run}`, env);
    assert.equal(resolved.status, status, resolved.stderr);
    assert.equal(await readFile(output, "utf8"), status === 0 ? `pnpm-version=${version}\n` : "");
  }
});

test("focused CI selection fails before tool setup or lane preparation", async () => {
  const steps = await readLaneAction();
  const setupNode = steps.findIndex((step) => step.id === "setup-node");
  const index = steps.findIndex((step) => step.id === "validate-selection");
  assert.ok(setupNode >= 0 && setupNode < index, "Use the selected Node before validating");
  const validation = steps[index];
  assert.ok(validation);
  assert.equal(validation.if, "inputs.test-file != ''");
  assert.notEqual(validation["continue-on-error"], true);
  assert.ok(typeof validation.run === "string");
  assert.ok(index < steps.findIndex((step) => step.id === "image-mode"));
  for (const name of [
    "Set up CI tools",
    "Build Go CLI for development installation proof",
    "Prepare lane",
  ]) {
    assert.ok(
      index < steps.findIndex((step) => step.name === name),
      `Validate selection before ${name}`,
    );
  }
  // Use a manifest member, a file owned by another lane, and a noncanonical path.
  for (const [file, status] of [
    ["tests/integration/local-first-agent-openshell-real.test.mjs", 0],
    ["tests/integration/ci-runner-process-ownership.test.ts", 1],
    ["tests/integration/../integration/local-first-agent-openshell-real.test.mjs", 1],
  ] as const) {
    const result = runShell(validation.run, {
      CI_SELECTED_LANE: "openshell",
      CI_SELECTED_TEST_FILE: file,
      OCC_CI_SUITE_VIEW: "default",
    });
    assert.equal(result.status, status, result.stderr);
    if (status !== 0) {
      assert.match(result.stderr, /invalid-file-selection/);
    }
  }
});

test("installer cache selection covers whole lanes and preserves focused image selection", async (t) => {
  const steps = await readLaneAction();
  const index = steps.findIndex((step) => step.id === "image-mode");
  const select = steps[index];
  assert.ok(typeof select?.run === "string");
  assert.ok(index < steps.findIndex((step) => step.id === "pnpm-store"));
  const root = await fixture(t);
  const compose = "tests/integration/local-first-agent-openshell-real.test.mjs";
  const withdrawal = "tests/integration/openshell-withdrawal-real.test.ts";
  const cases = [
    ["dev-up-k3d", "", "true", "false"],
    ["qa-matrix", "", "true", "false"],
    ["openshell", "", "true", "false"],
    ["qa-matrix", "tests/integration/qa-matrix-real.test.mjs", "true", "false"],
    ["dev-up-k3d", "tests/integration/dev-up-k3d-keycloak-real.test.ts", "true", "false"],
    ["openshell", "tests/integration/dev-up-openshell-k3d-real.test.mjs", "true", "false"],
    ["openshell", compose, "false", "true"],
    ["openshell", withdrawal, "false", "false"],
    ["openshell-policy", "", "true", "false", "full-integration"],
    ["openshell-installers", "", "true", "false", "full-integration"],
    ["openshell-policy", withdrawal, "false", "false", "full-integration"],
  ] as const;

  for (const [index, [lane, file, sourceBuild, firstAgent, view = "default"]] of cases.entries()) {
    const output = join(root, `image mode ${index}`);
    // Confusing these paths can leave an installer source build without a primed builder.
    const result = runShell(select.run, {
      CI_SELECTED_LANE: lane,
      CI_SELECTED_TEST_FILE: file,
      OCC_CI_SUITE_VIEW: view,
      GITHUB_OUTPUT: output,
    });
    assert.equal(result.status, 0, result.stderr);
    const skipBrowser = lane === "openshell-policy" || file === compose || file === withdrawal;
    assert.equal(
      await readFile(output, "utf8"),
      `source-build=${sourceBuild}\nfirst-agent=${firstAgent}\nskip-browser=${skipBrowser}\n`,
    );
    const context = {
      inputs: { lane, "test-file": file, "suite-view": view },
      steps: { "image-mode": { outputs: { "skip-browser": String(skipBrowser) } } },
      startsWith: (value: string, prefix: string) => value.startsWith(prefix),
    };
    for (const id of ["install-browser", "install-browser-certificates"]) {
      const condition = steps.find((step) => step.id === id)?.if;
      assert.equal(workflowCondition(condition, context), !skipBrowser, id);
    }
  }

  // Refuse unknown lanes and lanes outside the requested view before publishing outputs.
  for (const [lane, view, error, file = ""] of [
    ["__proto__", "default", /does not belong to the action suite view/],
    ["dev-up-k3d", "full-integration", /does not belong to the action suite view/],
    ["openshell", "invalid", /Unknown CI test suite view/],
    ["openshell-policy", "full-integration", /exactly match/, compose],
  ] as const) {
    const output = join(root, "invalid selection output");
    const result = runShell(select.run, {
      CI_SELECTED_LANE: lane,
      CI_SELECTED_TEST_FILE: file,
      OCC_CI_SUITE_VIEW: view,
      GITHUB_OUTPUT: output,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
    await assert.rejects(stat(output), { code: "ENOENT" });
  }
});

test("certificate source identity rejects replacement images and floating inputs", async () => {
  const { certificateSourceInputs } =
    await import("../../scripts/ci/hosted-source-build-resources.ts");
  const tree = "a".repeat(40);
  const image = `docker.io/library/node:24-bookworm@sha256:${"b".repeat(64)}`;
  const native = '{"commit":"authentic-source"}';
  const identity = certificateSourceInputs(tree, image, native, {});
  assert.match(identity, /^[a-f0-9]{64}$/);
  assert.notEqual(certificateSourceInputs(tree, image, `${native}\n`, {}), identity);
  assert.throws(() => certificateSourceInputs(tree, "node:24", native, {}), /Unpinned Node/);
  assert.throws(
    () =>
      certificateSourceInputs(tree, image, native, {
        OCC_DEVELOPMENT_K3S_IMAGE: "rancher/k3s:latest",
      }),
    /Unpinned K3s/,
  );
  for (const name of [
    "OCC_TEST_QA_CONTROLLER_IMAGE",
    "OCC_TEST_QA_RUNTIME_IMAGE",
    "OCC_TEST_QA_REPOSITORY_IMAGE",
    "OCC_TEST_QA_REPOSITORY_INPUT_DIRECTORY",
    "OCC_CI_RUNTIME_ARTIFACT_DIRECTORY",
  ]) {
    assert.throws(
      () => certificateSourceInputs(tree, image, native, { [name]: "replacement" }),
      /Regular source build conflicts/,
    );
  }
});
