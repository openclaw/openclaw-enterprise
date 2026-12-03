/**
 * The private Git fixture owns the origin and invokes this once on a fresh hosted runner.
 * Keep raw setup, test, credentials and journey records private. Release the aggregate's
 * result only after the selected test, its evidence, and removal of the owned cluster succeed.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  projectSkipperRunnerReceipt,
  skipperFailureSummary,
  skipperInstalledProof,
  skipperImageScope,
} from "./skipper-release.ts";
import { imageConfigDigest } from "./image-config-digest.ts";
import {
  readSkipperJourney,
  recordSkipperCheckpoint,
  recordSkipperInstallerExit,
  recordSkipperTestFailure,
} from "./skipper-failure-receipt.ts";
import { createInterface } from "node:readline";
import { recordColdInstallIntent, settleSkipperInstall } from "./skipper-cold-install-custody.ts";
import {
  coldMinutes,
  skipperColdRecoveryProof,
} from "../../tests/helpers/skipper-cold-recovery.ts";
import {
  kubectl,
  modelContainer,
  routeModelProvider,
  run,
  startLocalSetup,
  workDirectory,
} from "./first-agent-smoke.ts";

const env = process.env;
const lane = "skipper-prepared-git-installed";
const minute = 60_000;
const coldRecovery = env.OCC_TEST_SKIPPER_COLD_RECOVERY === "1";
if (coldRecovery) {
  assert.equal(env.OCC_TEST_SKIPPER_TEAM_REVIEW, "0");
  assert.equal(
    env.CI_RUNNER_DEADLINE_MS,
    undefined,
    "allocate the documented manual runner window",
  );
  assert.ok(env.DOCKER_HOST?.startsWith("unix:///") && env.DOCKER_CONTEXT === undefined);
}
const read = async (path) => JSON.parse(await readFile(path));
const output = async (command, args) => (await run(command, args)).stdout.trim();
await recordSkipperCheckpoint("skipper_stage", "preflight");
const sourceCommit = await output("git", ["rev-parse", "HEAD"]);
assert.equal(sourceCommit, env.GITHUB_SHA);
assert.equal(await output("git", ["status", "--porcelain"]), "");
const attempt = env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT;
assert.match(attempt, /^\d+-\d+$/);
const id = createHash("sha256")
  .update(sourceCommit + ":" + attempt)
  .digest("hex")
  .slice(0, 12);
const cluster = "occ-dev-skipper-" + id;
const directory = join(workDirectory, cluster);
await mkdir(directory, { mode: 0o700 }); // Refuse a second use of this attempt.
const database = "openclaw_k8s_skipper_" + id;
const install = {
  ...env,
  OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
  OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
  OCC_DEVELOPMENT_SANDBOX_DRIVER: "none",
  OCC_DEVELOPMENT_PROTECTED_EGRESS: "0",
  OCC_DEVELOPMENT_CONTAINER_ENGINE: "docker",
  // This is a dedicated hosted runner. Select the three dev-up ports explicitly so the
  // kubeconfig check and post-cleanup probe use exactly the ports the launcher received.
  OCC_DEVELOPMENT_KUBERNETES_API_PORT: "6443",
  OPENCLAW_DEV_PORT: "3000",
  OCC_DEVELOPMENT_BROWSER_PORT: "8443",
  OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
  OCC_DEVELOPMENT_STATE_DIRECTORY: join(directory, "local-setup"),
  OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "1200",
  OCC_DEVELOPMENT_DATABASE_NAME: database,
};
assert.ok(install.OCC_TEST_SKIPPER_PRIVATE_GIT_WITNESS && install.OCC_DEVELOPMENT_REPOSITORY_IMAGE);
delete install.OPENAI_API_KEY;
const privateResult = join(directory, "selected-test-result.json");
const registry = env.OCC_SKIPPER_IMAGE_REGISTRY_CONTAINER;
assert.match(registry, /^[a-f0-9]{64}$/);
const releaseRegistry = () => run("docker", ["rm", "--force", "--volumes", registry]);
const cleanup = coldRecovery ? [] : [releaseRegistry];
const proof = skipperInstalledProof(env.OCC_TEST_SKIPPER_TEAM_REVIEW === "1");
const progress = (name) => console.log("Private Git acceptance: " + name);
const noCluster = async () => {
  const names = await output("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  assert.ok(!names.split("\n").some((name) => name.startsWith("k3d-" + cluster + "-")));
  const nets = await output("docker", ["network", "ls", "--format", "{{.Name}}"]);
  assert.ok(!nets.split("\n").includes("k3d-" + cluster));
};

// kubectl allocates and reports the local port. Keep that exact process until the test finishes.
async function applicationDatabase(stack, system) {
  const key = await kubectl(stack, [
    "-n",
    system,
    "get",
    "secret",
    "occ-database",
    "-o",
    "jsonpath={.data.application-url}",
  ]);
  const url = new URL(Buffer.from(key.stdout, "base64").toString("utf8"));
  assert.equal(url.username, "occ_app");
  assert.equal(url.hostname, "postgres." + system + ".svc.cluster.local");
  assert.equal(url.pathname, "/" + database);
  assert.equal(url.search, "");
  const forward = spawn(
    "kubectl",
    [
      "--kubeconfig",
      stack.kubeconfig,
      "--context",
      stack.context,
      "-n",
      system,
      "port-forward",
      "--address=127.0.0.1",
      "svc/postgres",
      ":5432",
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(forward, "exit");
  stopForward = async () => {
    forward.kill();
    await exited;
  };
  cleanup.push(stopForward);
  const lines = createInterface({ input: forward.stdout });
  const line = await Promise.race([
    once(lines, "line", { signal: AbortSignal.timeout(30_000) }).then(([value]) => value),
    exited.then(() => {
      throw new Error("database forward exited");
    }),
  ]);
  const [, port] = /^Forwarding from 127\.0\.0\.1:(\d+) -> 5432$/.exec(line);
  url.hostname = "127.0.0.1";
  url.port = port;
  return url.href;
}

// occ dev up imports a platform image under a new local digest. Bind its actual CRI
// config ID to the built image, rather than assuming registry and imported manifest IDs match.
async function checkImage(stack, selected, built) {
  assert.match(built, /@sha256:[a-f0-9]{64}$/);
  const name = "import-" + createHash("sha256").update(built).digest("hex").slice(0, 12);
  assert.match(selected, /@sha256:[a-f0-9]{64}$/);
  assert.ok(selected.includes("/" + name + "@"));
  const node = stack.context + "-server-0";
  const image = JSON.parse(await output("docker", ["exec", node, "crictl", "inspecti", selected]));
  // A classic Docker image store reports the config in Id. With the newer containerd
  // store Id can be an index; inspect its linux/amd64 descriptor for the config digest.
  const inspect = async (...flags) =>
    JSON.parse(await output("docker", ["image", "inspect", ...flags, built]))[0];
  let local = await inspect();
  if (local.Id !== image.status.id) {
    local = await inspect("--platform", "linux/amd64");
  }
  assert.equal(local.Config.Labels["org.opencontainers.image.revision"], sourceCommit);
  // The import copied the local platform manifest blob into the node, where it is
  // readable without host privileges; imageConfigDigest checks it against its digest.
  const config = await imageConfigDigest(
    local,
    async (digest) =>
      (await run("docker", ["exec", node, "ctr", "-n", "k8s.io", "content", "get", digest])).stdout,
  );
  assert.match(config, /^sha256:[a-f0-9]{64}$/);
  assert.equal(image.status.id, config);
  return { built: built.split("@")[1], installed: selected.split("@")[1], config };
}

let phase = "fresh cluster preflight";
let failed = false;
let runnerReceipt;
let coldStages;
let installedNodeImage;
let imageDigests;
let clusterCleanupVerified = false;
let cleanupFailed = false;
let installerFailure;
let installInvoked = false;
let coldBound = false;
let stopForward = async () => {};
const coldIntent = join(directory, "cold-install-intent.json");
try {
  await noCluster();
  if (coldRecovery) {
    const names = await output("docker", ["ps", "-a", "--format", "{{.Names}}"]);
    const networks = await output("docker", ["network", "ls", "--format", "{{.Name}}"]);
    assert.ok(!names.split("\n").includes(modelContainer));
    assert.ok(!networks.split("\n").includes(modelContainer));
    const volumes = await output("docker", ["volume", "ls", "--format", "{{.Name}}"]);
    assert.ok(!volumes.split("\n").includes("k3d-" + cluster + "-images"));
    assert.equal(env.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY, join(workDirectory, "model"));
    assert.equal(
      await output("docker", ["inspect", "--format", "{{.Id}} {{.Name}}", registry]),
      registry + " /oce-first-agent-smoke-registry",
    );
    await recordColdInstallIntent(coldIntent, {
      checkout: process.cwd(),
      sourceSha: sourceCommit,
      cluster,
      database,
      stateDirectory: install.OCC_DEVELOPMENT_STATE_DIRECTORY,
      dockerHost: env.DOCKER_HOST,
      dockerContext: env.DOCKER_CONTEXT,
      dockerId: await output("docker", ["info", "--format", "{{.ID}}"]),
      registryId: registry,
      modelDirectory: env.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY,
    });
    coldBound = true;
    cleanup.push(releaseRegistry);
    progress("cold install intent " + coldIntent);
  }
  phase = "install checkout images, prepared repository service and fresh application database";
  await recordSkipperCheckpoint("skipper_stage", "install");
  progress(phase);
  installInvoked = true;
  const stack = await startLocalSetup(install, { privateInstall: true }).catch(async (error) => {
    installerFailure = await recordSkipperInstallerExit(error.result);
    throw error;
  });
  const { state, context, kubeconfig } = stack;
  assert.equal(state.cluster, cluster);
  assert.equal(state.databaseName, database);
  assert.equal(state.sandboxDriver, "none");
  assert.ok(!state.protectedEgress);
  if (coldRecovery) {
    assert.equal(state.containerEngine, "docker");
    assert.equal(state.dockerHost, env.DOCKER_HOST);
    assert.equal(state.deploymentMode, "k3d");
  }
  const uid = async () =>
    (await kubectl(stack, ["get", "namespace", "kube-system", "-o", "jsonpath={.metadata.uid}"]))
      .stdout;
  const clusterUID = await uid();
  assert.match(clusterUID, /^[a-f0-9-]{36}$/);
  cleanup.push(async () => {
    assert.equal(await uid(), clusterUID);
    await run("bin/occ", ["dev", "down"], { env: install, timeout: 12 * minute });
    await noCluster();
    for (const port of [6443, 3000, 8443]) {
      const server = createServer().listen(port, "127.0.0.1");
      await once(server, "listening");
      server.close();
      await once(server, "close");
    }
    clusterCleanupVerified = true;
    progress("owned cluster and network removed; installation ports released");
  });

  if (coldRecovery) {
    installedNodeImage = await output("docker", [
      "inspect",
      "--format",
      "{{.Config.Image}}",
      "k3d-" + cluster + "-server-0",
    ]);
    assert.match(installedNodeImage, /^\S+@sha256:[0-9a-f]{64}$/u);
  }

  phase = "bind installed image identities and model fixture";
  await recordSkipperCheckpoint("skipper_stage", "bind-images");
  const helm = await read(join(stack.directory, "helm-values.json"));
  const config = JSON.parse(
    await output("yq", ["-o=json", ".", join(stack.directory, "installation.yaml")]),
  );
  const images = config.drivers.compute.configuration.images;
  const { codexSeccompProfile = null } = config.drivers.compute.configuration.runtime;
  if (codexSeccompProfile !== null) {
    assert.match(codexSeccompProfile, /^openclaw\/codex-[\w.-]+-[0-9a-f]{64}\.json$/);
  }
  assert.ok(
    config.repository?.preparedGitHub &&
      !config.drivers.repo &&
      config.repository.nativeSender &&
      !config.drivers.sandbox,
  );
  assert.equal(helm.repositoryCredentials.authority, "prepared-git");
  assert.equal(images.gateway, images.agent);
  imageDigests = {
    controller: await checkImage(
      stack,
      helm.images.controller,
      env.OCC_DEVELOPMENT_CONTROLLER_IMAGE,
    ),
    runtime: await checkImage(stack, images.agent, env.OCC_KUBERNETES_RUNTIME_IMAGE),
    repository: await checkImage(
      stack,
      helm.repositoryCredentials.image,
      env.OCC_DEVELOPMENT_REPOSITORY_IMAGE,
    ),
  };
  progress("installed controller, agent, gateway and repository image identities verified");
  const modelDirectory = env.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY;
  await routeModelProvider(stack, modelDirectory, env.OCC_KUBERNETES_RUNTIME_IMAGE, {
    journey: "PROBE_SKIPPER_PREPARED_COMPUTE",
    cleanup,
  });

  if (coldRecovery) {
    const containerId = await output("docker", ["inspect", "--format", "{{.Id}}", modelContainer]);
    const networkId = await output("docker", [
      "network",
      "inspect",
      "--format",
      "{{.Id}}",
      modelContainer,
    ]);
    assert.match(containerId, /^[0-9a-f]{64}$/u);
    assert.match(networkId, /^[0-9a-f]{64}$/u);
    await writeFile(
      join(directory, "cold-model-owned.json"),
      JSON.stringify({
        containerId,
        networkId,
        modelContainer,
        clusterUID,
        installedNodeImage,
      }) + "\n",
      { flag: "wx", mode: 0o600, flush: true },
    );
  }

  phase = "bind application database, namespace and owned cluster UID";
  await recordSkipperCheckpoint("skipper_stage", "bind-database");
  const system = state.platformNamespace;
  const apiOrigin = stack.origin;
  const serviceKey = (await read(stack.keyPath)).data.key;
  const namespaces = await stack.api("GET", "/namespaces");
  const ready = namespaces.filter((n) => n.name === "default" && n.status === "ready");
  assert.equal(ready.length, 1);
  const input = join(directory, "test-input.json");
  await writeFile(
    input,
    JSON.stringify({
      sourceCommit,
      topology: "compute-owned-prepared-private-git",
      clusterUID,
      kubeconfig,
      context,
      system,
      apiOrigin,
      namespaceId: ready[0].id,
      modelDirectory,
      modelContainer,
      directory,
      runtimeImage: images.agent,
      codexSeccompProfile,
      kubernetesServer: "https://127.0.0.1:6443",
    }),
    { flag: "wx", mode: 0o600 },
  );
  const databaseUrl = await applicationDatabase(stack, system);

  // The scheduled warm test retains its 30/38/42-minute limits. The manual
  // cold test needs real expiry, exact teardown, and a second deployment.
  // Its raw result and runner diagnostics stay in the private directory. Publish only a pass
  // with the exact selected case, all required journey stages and allowlisted runner fields.
  phase = "run selected installed native Git test";
  await recordSkipperCheckpoint("skipper_stage", "selected-test");
  progress(phase);
  const runner = await run(
    process.execPath,
    [
      "scripts/ci/run-tests.ts",
      "run",
      lane,
      "--state",
      join(directory, "runner-state.json"),
      "--results",
      privateResult,
    ],
    {
      env: {
        ...env,
        OCC_TEST_DATABASE_URL: databaseUrl,
        OCC_TEST_SKIPPER_COMPUTE_SERVICE_KEY: serviceKey,
        OCC_TEST_SKIPPER_COMPUTE_INPUTS: input,
        CI_RUNNER_TEST_TIMEOUT_MS: String((coldRecovery ? coldMinutes.file : 38) * minute),
      },
      timeout: (coldRecovery ? coldMinutes.runner : 42) * minute,
    },
  ).then(
    () => ({ status: 0 }),
    (error) => error.result ?? {},
  );
  const testFailed = runner.status !== 0;
  const resultText = testFailed ? await readFile(privateResult, "utf8").catch(() => "") : "";
  if (testFailed) {
    // Report only a known phase, source location, or failure category. Both raw streams
    // and the runner's private diagnostics can contain the synthetic credentials.
    const text =
      String(runner.stderr) +
      String(runner.stdout) +
      resultText +
      (await readFile(join(directory, "runner-state.json.diagnostics.json"), "utf8").catch(
        () => "",
      ));
    // Optional journey records may be incomplete when the test fails.
    console.error(
      "Installed test failed (%s, runner-exit=%s)",
      skipperFailureSummary(resultText, process.cwd(), text),
      runner.code ?? "unknown",
    );
  }
  const ledgerPath = join(directory, "compute-journey.jsonl");
  const failure = testFailed
    ? await recordSkipperTestFailure(
        resultText,
        ledgerPath,
        env.OCC_TEST_SKIPPER_TEAM_REVIEW === "1",
      )
    : undefined;
  const entries = failure?.entries ?? (await readSkipperJourney(ledgerPath, false));
  const records = entries.map((entry) => entry.phase);
  const observed = records.filter((p) => proof.includes(p));
  const coldEntries = entries.filter(({ phase }) => skipperColdRecoveryProof.includes(phase));
  for (const { phase } of coldEntries) {
    progress(phase);
  }
  for (const name of observed) {
    progress(name);
  }
  if (failure) {
    if (coldRecovery) {
      const lastCold = records.findLast(
        (phase) => typeof phase === "string" && /^cold-[a-z-]{1,72}$/.test(phase),
      );
      if (lastCold) {
        progress("last cold checkpoint " + lastCold);
      }
    }
    if (failure.gatewayChat) {
      const { httpStatus, gatewayCategory, runtimeSignal, modelRequestObservation } =
        failure.gatewayChat;
      console.error(
        "Gateway HTTP %s, %s, %s. Synthetic model request: %s.",
        httpStatus ?? "unknown",
        gatewayCategory ?? "unknown",
        runtimeSignal ?? "unknown",
        modelRequestObservation ?? "unknown",
      );
    }
    if (records.includes("repository-binding-withdrawn-discovery-released")) {
      console.error("Repository binding withdrawn and held discovery released.");
    }
    const completion = entries.find((e) => e.phase === "native-command-completion-mismatch");
    if (completion) {
      console.error("Native command chat completion did not match the expected marker.");
      const { modelDiagnosticsAvailable, modelRequests, modelResults, markerSeen } = completion;
      if (
        modelDiagnosticsAvailable === true &&
        [modelRequests, modelResults].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        typeof markerSeen === "boolean"
      ) {
        console.error(
          "Synthetic model requests=%d, results=%d, completion marker seen in native result=%s.",
          modelRequests,
          modelResults,
          markerSeen,
        );
      } else {
        console.error("Synthetic model completion diagnostics unavailable.");
      }
      const { nativePolls, nativeStatus, nativeExitCode, nativeSessionPresent } = completion;
      if (
        Number.isSafeInteger(nativePolls) &&
        nativePolls >= 0 &&
        ["running", "completed", "deadline", "tool-denied", "unrecognized"].includes(
          nativeStatus,
        ) &&
        (nativeExitCode === null || Number.isInteger(nativeExitCode)) &&
        typeof nativeSessionPresent === "boolean"
      ) {
        console.error(
          "Native command status=%s, exit=%s, session present=%s, polls=%d.",
          nativeStatus,
          nativeExitCode,
          nativeSessionPresent,
          nativePolls,
        );
      }
    }
    const last = failure.last === "unknown" ? "before first test checkpoint" : failure.last;
    console.error("Last observed installed test checkpoint: %s", last);
    assert.fail("selected test runner failed");
  }
  await recordSkipperCheckpoint("skipper_stage", "verify-proof");
  assert.deepEqual(observed, proof);
  assert.deepEqual(
    coldEntries.map(({ phase }) => phase),
    coldRecovery ? skipperColdRecoveryProof : [],
  );
  if (coldRecovery) {
    // This manual artifact is not the standard release-qualification receipt.
    coldStages = coldEntries;
  }
  assert.equal(records.at(-1), proof.at(-1));
  const summary = await read(privateResult);
  assert.equal(summary.sourceSha, sourceCommit);
  assert.equal(summary.lane, lane);
  assert.equal(summary.status, "passed");
  assert.equal(summary.exitCode, 0);
  assert.deepEqual(summary.counts, { passed: 1, failed: 0, skipped: 0, todo: 0, total: 1 });
  assert.deepEqual(summary.issues, []);
  runnerReceipt = projectSkipperRunnerReceipt(summary);
} catch (error) {
  failed = true;
  // The error stack can include private subprocess stderr in its message.
  console.error(
    "Private Git acceptance failed: %s (%s)",
    phase,
    installerFailure ?? (error.code === "ERR_ASSERTION" ? "assertion failed" : "operation failed"),
  );
} finally {
  const reportCleanupFailure = () => {
    failed = true;
    cleanupFailed = true;
    console.error("Private Git acceptance: owned resource cleanup failed");
  };
  const returnInstallation = async () => {
    const returned = await settleSkipperInstall(
      cleanup,
      coldRecovery
        ? {
            bound: coldBound,
            installInvoked,
            completed: !failed && runnerReceipt !== undefined,
            stopForward,
          }
        : undefined,
      coldRecovery ? undefined : reportCleanupFailure,
    );
    if (returned === "held") {
      failed = true;
      progress(
        coldBound
          ? "venue return held; reconcile the original install using " + coldIntent
          : "install did not start; the operator retains its prepared image inputs",
      );
    } else {
      if (coldRecovery) {
        const containers = await output("docker", [
          "ps",
          "-a",
          "--no-trunc",
          "--format",
          "{{.ID}} {{.Names}}",
        ]);
        const networks = await output("docker", ["network", "ls", "--format", "{{.Name}}"]);
        assert.ok(
          !containers
            .split("\n")
            .some((line) => line.startsWith(registry + " ") || line.endsWith(" " + modelContainer)),
        );
        assert.ok(!networks.split("\n").includes(modelContainer));
        const socket = createServer().listen(5000, "127.0.0.1");
        await once(socket, "listening");
        await new Promise((resolve) => socket.close(resolve));
      }
      await rm(env.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY, { recursive: true, force: true });
    }
  };
  await returnInstallation().catch(async (error) => {
    await recordSkipperCheckpoint("skipper_installed_cleanup", "failed");
    if (!coldRecovery) {
      throw error;
    }
    reportCleanupFailure();
    progress("venue return held; reconcile the original install using " + coldIntent);
  });
  await recordSkipperCheckpoint(
    "skipper_installed_cleanup",
    cleanupFailed ? "failed" : clusterCleanupVerified ? "passed" : "unknown",
  );
}

if (failed || !runnerReceipt) {
  process.exitCode = 1;
} else if (coldStages) {
  await recordSkipperCheckpoint("skipper_stage", "write-success-receipt");
  await writeFile(
    join(env.RUNNER_TEMP, "skipper-cold-recovery-result.json"),
    JSON.stringify(
      {
        sourceCommit,
        imageDigests,
        installedNodeImage,
        counts: runnerReceipt.counts,
        coldStages,
        cleanup: "passed",
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  await rm(directory, { recursive: true });
  progress("cold recovery passed; owned resources retired");
  await recordSkipperCheckpoint("skipper_stage", "finish-fixture");
} else {
  // No raw ledger, test output, Git/model traffic, database URLs, kubeconfig or diagnostics.
  // Retain only actual, passing runner evidence accepted by Full Integration's aggregator.
  await recordSkipperCheckpoint("skipper_stage", "write-success-receipt");
  const results = join(env.RUNNER_TEMP, "results");
  const receipt = {
    ...runnerReceipt,
    cleanup: { status: "passed" },
    lane,
    imageDigests,
    imageScope: skipperImageScope,
    proof: [...proof, "owned-cluster-and-synthetic-model-removed"],
  };
  await mkdir(results, { recursive: true });
  await writeFile(join(results, lane + ".json"), JSON.stringify(receipt, null, 2), { flag: "wx" });
  await appendFile(
    env.GITHUB_STEP_SUMMARY,
    [
      "### Installed private Git acceptance",
      "",
      "Source: " + sourceCommit,
      "\nSelected test: 1 passed, 0 failed, 0 skipped.",
      ...proof.map((p) => "- " + p),
      "- Synthetic model removed and owned cluster deletion verified.",
      "",
    ].join("\n"),
  );
  await rm(directory, { recursive: true });
  progress("selected test 1 passed, 0 failed, 0 skipped; owned resources retired");
  await recordSkipperCheckpoint("skipper_stage", "finish-fixture");
}
