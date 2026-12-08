import { hasResourceId, record } from "./egress-observation-values.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import pg from "pg";
import {
  runSkipperOperation,
  skipperOperationDiagnostic,
} from "../../scripts/ci/skipper-release.ts";
import {
  observeAgentStop,
  STOP_PHASE_TIMEOUT_MS,
} from "../../scripts/ci/first-agent-smoke/process.ts";
import { defaultAgentModel } from "../../apps/controller/src/console/agents/starter-model.mts";
import { createHarnessConfiguration } from "./harness-configuration.ts";
import {
  assertConnectedResponse,
  assertSecretReference,
  serializeConnectedRequest,
  sendConnectedRequest,
  validateConnectedDatabaseUrl,
} from "./egress-connected-inputs.mjs";
import { parseNativeObservation } from "./normal-agent-observation-receipts.ts";
import { codexRepositoryEvidenceScript } from "./normal-agent-codex-evidence.ts";

const exec = promisify(execFile);
/** @param {unknown} value */
function identified(value) {
  assert.ok(hasResourceId(value), "expected an identified controller resource");
  return value;
}

export async function waitFor(description, observe, timeout = 120_000) {
  const end = Date.now() + timeout;
  do {
    const value = await observe();
    if (value) {
      return value;
    }
    await delay(500);
  } while (Date.now() < end);
  assert.fail("timed out: " + description);
}

/**
 * @param {import("./egress-upgrade-contracts.ts").ConnectedApi} api
 * @param {string} agentPath
 */
export async function configureSkipperTransport(api, agentPath) {
  const path = agentPath + "/runtime-credentials";
  const { transportConfigured } = record(await api("GET", path));
  assert.equal(typeof transportConfigured, "boolean", "expected boolean transportConfigured");
  if (transportConfigured === false) {
    await api("POST", path, {});
  }
}

/** Operate only the supplied fresh, local Compute installation and its synthetic model. */
export async function prepareComputeSkipper(t, inputPath, repositoryRef, lifecycle) {
  // Keep the controller key in this client, never in the environment inherited by Git or kubectl.
  const serviceKey = process.env.OCC_TEST_SKIPPER_COMPUTE_SERVICE_KEY;
  delete process.env.OCC_TEST_SKIPPER_COMPUTE_SERVICE_KEY;
  assert.ok(serviceKey && !/\s/.test(serviceKey));
  const input = JSON.parse(await readFile(inputPath));
  const {
    apiOrigin,
    namespaceId,
    system,
    kubeconfig,
    context,
    clusterUID,
    modelDirectory,
    modelContainer,
    directory,
  } = input;
  assert.equal(input.topology, "compute-owned-prepared-private-git");
  assert.match(apiOrigin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.match(namespaceId, /^ns_[A-Za-z0-9_-]+$/);
  assert.match(context, /^k3d-occ-dev-skipper-[a-f0-9]{12}$/);
  assert.equal(modelContainer, "oce-first-agent-smoke-model");
  assert.match(clusterUID, /^[a-f0-9-]{36}$/);
  assert.equal(input.sourceCommit, (await exec("git", ["rev-parse", "HEAD"])).stdout.trim());
  const kubectlWithTimeout = (timeout, ...args) =>
    exec("kubectl", ["--kubeconfig", kubeconfig, "--context", context, ...args], {
      maxBuffer: 8 * 1024 * 1024,
      timeout,
    });
  const kubectl = (...args) => kubectlWithTimeout(240_000, ...args);
  const kc = async (...args) => (await kubectl(...args)).stdout;
  const resource = async (...args) => JSON.parse(await kc("get", ...args, "-o", "json"));
  const uid = async () => (await resource("namespace", "kube-system")).metadata.uid;
  // Use occ dev up's actual context, never an alias or the runner's default cluster.
  const binding = JSON.parse(await kc("config", "view", "--minify", "-o", "json"));
  assert.equal(binding["current-context"], context);
  assert.equal(binding.contexts[0].context.cluster, context);
  assert.equal(binding.clusters[0].name, context);
  assert.equal(binding.clusters[0].cluster.server, input.kubernetesServer);
  assert.match(input.kubernetesServer, /^https:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.equal(await uid(), clusterUID);
  const nodes = (await resource("nodes")).items.map((n) => n.metadata.name);
  assert.deepEqual(nodes, [context + "-server-0"]);
  const requestApi = async (method, path, body, status = 200) => {
    const wire = serializeConnectedRequest(method, path, body);
    const response = await sendConnectedRequest(
      { apiOrigin, serviceKey },
      wire,
      AbortSignal.timeout(20_000),
    );
    return assertConnectedResponse(
      { status: response.status, body: await response.json() },
      status,
    );
  };
  const api = (method, ...args) => {
    if (method !== "GET") {
      lifecycle?.admit();
    }
    return requestApi(method, ...args);
  };
  const pool = new pg.Pool({
    connectionString: validateConnectedDatabaseUrl(process.env.OCC_TEST_DATABASE_URL),
    connectionTimeoutMillis: 5000,
    statement_timeout: 10000,
  });
  const inst = await api("GET", "/installation");
  assert.ok(hasResourceId(inst), "expected the Installation ID");
  assert.equal(inst.id, (await pool.query("SELECT id FROM occ.installation")).rows[0].id);
  const { items: nss } = await resource(
    "namespaces",
    "-l",
    "openclaw.dev/namespace=" + namespaceId,
  );
  assert.ok(nss.length > 0, "the accepted OCC Namespace must have live Kubernetes placement");
  const brokerIngress = async () =>
    (
      await resource(
        "networkpolicy",
        "openclaw-enterprise-prepared-repository-ingress",
        "-n",
        system,
      )
    ).spec.ingress ?? [];
  assert.deepEqual(
    await brokerIngress(),
    [],
    "this fresh installation must start with broker ingress closed",
  );
  const ledger = join(directory, "compute-journey.jsonl");
  const checkpoint = (phase, data = {}) =>
    writeFile(ledger, JSON.stringify({ phase, time: new Date().toISOString(), ...data }) + "\n", {
      flag: "a",
      mode: 0o600,
      flush: true,
    });
  const root = "/namespaces/" + namespaceId;
  const create = (p, b) => api("POST", root + "/" + p, b, 201);
  const id = randomUUID();
  await checkpoint("create-synthetic-model-secret", {
    source: input.sourceCommit,
    clusterUID,
    topology: input.topology,
  });
  const secret = await create("secrets", {
    name: "skipper-compute-model-" + id,
    value: "sk-synthetic-qualification-" + id,
  });
  assertSecretReference(secret);
  assert.ok(hasResourceId(secret), "expected the model Secret ID");
  const values = createHarnessConfiguration("codex", defaultAgentModel);
  const workspaceRoot = "/home/node/workspace";
  values.agents.defaults.workspace = workspaceRoot;
  Object.assign(values.plugins.entries.codex.config.appServer, {
    approvalPolicy: "never",
    sandbox: "workspace-write",
    remoteWorkspaceRoot: workspaceRoot,
  });
  const config = await create("configurations", { kind: "agent", values });
  assert.ok(hasResourceId(config), "expected the configuration ID");
  const agent = identified(
    await create("agents", {
      name: "skipper-compute-" + id,
      configurationId: config.id,
      executionMode: "dedicated",
      harnessAuth: { method: "api_key", source: secret.ref },
      repositoryAccess: {
        defaultProfile: "git-write",
        repositories: [{ repositoryRef, profile: "git-write" }],
      },
    }),
  );
  const agentPath = root + "/agents/" + agent.id;
  const query = (text, params) => pool.query(text, params);
  const pods = () => resource("pods", "-A", "-l", "openclaw.dev/agent=" + agent.id);
  t.after(async () => {
    if (lifecycle && !lifecycle.close()) {
      await checkpoint("cold-agent-teardown-held-for-reconciliation");
      return;
    }
    assert.equal(await uid(), clusterUID);
    await checkpoint("owned-agent-delete-started", { agentId: agent.id });
    await requestApi("DELETE", agentPath, undefined, 202);
    await waitFor(
      "owned Agent pods and open repository sessions retired",
      async () => {
        const { items } = await pods();
        const { rows } = await query(
          "SELECT phase FROM occ.repository_session_attempts WHERE namespace_id=$1 AND agent_id=$2 AND phase IN ('opening','open','closing')",
          [namespaceId, agent.id],
        );
        return !items.length && !rows.length;
      },
      300_000,
    );
    await waitFor(
      "the owned revision broker ingress peer removed",
      async () => (await brokerIngress()).length === 0,
    );
    await checkpoint("owned-agent-retired-cluster-cleanup-still-required");
  });
  // node:test runs after hooks in registration order: the session read above needs this pool.
  t.after(() => pool.end());
  const role = await create("iam/roles", {
    name: "skipper-compute-model-" + id,
    permissions: [{ action: "operate", resourceKind: "secret" }],
  });
  assert.ok(hasResourceId(role), "expected the role resource identity");
  await create("iam/access-bindings", {
    subjectKind: "identity",
    subjectId: agent.servicePrincipalId,
    roleId: role.id,
    resourceKind: "secret",
    resourceId: secret.id,
  });
  await configureSkipperTransport(api, agentPath);
  await checkpoint("deploy-request-started", { agentId: agent.id });
  const revision = identified(await api("POST", agentPath + "/deploy", { development: true }, 202));
  const harnessSelection = record(revision.harness);
  assert.equal(harnessSelection.mode, "dedicated");
  assert.equal(harnessSelection.id, "codex");
  assert.equal(revision.sandboxDriverId, undefined);
  assert.deepEqual(record(revision.repositoryCredentials).bindings, [
    { repositoryRef, profile: "git-write" },
  ]);
  const waitForDeployment = (revisionId) =>
    waitFor(
      "the admitted Compute-owned deployment to succeed with its revision active",
      async () => {
        const deployment = record(await api("GET", agentPath + "/deployments/" + revisionId));
        assert.notEqual(deployment.status, "failed", "Compute deployment failed");
        if (deployment.status !== "succeeded") {
          return false;
        }
        const current = record(await api("GET", agentPath));
        return current.activeRevisionId === revisionId && current.desiredRuntimeState === "running";
      },
      720_000,
    );
  await waitForDeployment(revision.id);
  const hash = (id) => createHash("sha256").update(id).digest("hex").slice(0, 12);
  const select = async (revisionId = revision.id) => {
    const configMap = "gateway-" + hash(agent.id) + "-rev-" + hash(revisionId);
    const entries = (await pods()).items;
    const p = (role) => {
      const found = entries.filter(
        ({ metadata: m }) =>
          !m.deletionTimestamp && m.labels["openclaw.dev/workload-role"] === role,
      );
      assert.equal(found.length, 1, "exactly one " + role + " for the dedicated Agent");
      const pod = found[0];
      assert.ok(pod.status.conditions.some((c) => c.type === "Ready" && c.status === "True"));
      if (role === "gateway") {
        assert.ok(pod.spec.volumes.some((v) => v.configMap?.name === configMap));
        assert.equal(
          pod.spec.containers.find((c) => c.name === "gateway").image,
          input.runtimeImage,
        );
      } else {
        assert.equal(pod.metadata.labels["openclaw.dev/revision"], revisionId);
        assert.equal(
          pod.spec.containers.find((c) => c.name === "agent")?.image,
          input.runtimeImage,
        );
      }
      return pod;
    };
    return { gateway: p("gateway"), harness: p("agent") };
  };
  const { gateway, harness } = await select();
  assert.ok(
    nss.some((n) => n.metadata.name === harness.metadata.namespace),
    "the Agent belongs to the bound tenant placement",
  );
  const hc = harness.spec.containers.find((c) => c.name === "agent");
  for (const name of ["prepare-repository-material", "prepare-repository-native-git"]) {
    assert.equal(harness.spec.initContainers.find((c) => c.name === name)?.image, hc.image, name);
  }
  assert.equal(harness.spec.securityContext.runAsNonRoot, true);
  assert.equal(hc.securityContext.allowPrivilegeEscalation, false);
  const seccomp = hc.securityContext.seccompProfile ?? harness.spec.securityContext.seccompProfile;
  assert.deepEqual(
    seccomp,
    input.codexSeccompProfile === null
      ? { type: "RuntimeDefault" }
      : { type: "Localhost", localhostProfile: input.codexSeccompProfile },
  );
  assert.notEqual(harness.spec.serviceAccountName, gateway.spec.serviceAccountName);
  assert.doesNotMatch(
    JSON.stringify(harness.spec),
    /occ-repository-app|prepared-repository|custody\.key|private-key\.pem|openshell/i,
  );
  assert.ok(
    hc.volumeMounts.some(
      (m) => m.mountPath === workspaceRoot && m.name === "openclaw-workspace" && !m.readOnly,
    ),
    "Codex and the Agent container must share the retained workspace for the fixture barrier",
  );
  assert.ok(
    hc.volumeMounts.some((m) => m.mountPath === "/run/oce/repository-credentials" && m.readOnly),
  );
  assert.ok(
    hc.env.some(
      (e) => e.name === "PATH" && e.value?.startsWith("/opt/oce/repository-credentials/bin:"),
    ),
  );
  assert.ok(
    !hc.env.some((e) =>
      ["GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"].includes(
        e.name,
      ),
    ),
  );
  const peer = (
    await resource("networkpolicy", "openclaw-enterprise-prepared-repository-ingress", "-n", system)
  ).spec.ingress;
  assert.equal(peer?.length, 1, "fresh installation must grant only the admitted Compute peer");
  assert.equal(peer[0].from.length, 1);
  const labels = peer[0].from[0].podSelector.matchLabels;
  assert.ok(
    Object.values(labels).includes(revision.id),
    "the broker peer must be bound to this revision",
  );
  for (const [key, value] of Object.entries(labels)) {
    assert.equal(harness.metadata.labels[key], value);
  }
  assert.equal(peer[0].ports[0].port, 8443);
  assert.equal(labels["openclaw.dev/workload-role"], "agent");
  assert.equal(labels["openclaw.dev/agent"], agent.id);
  assert.equal(labels["openclaw.dev/namespace"], namespaceId);
  assert.equal(labels["openclaw.dev/service-principal"], agent.servicePrincipalId);
  assert.equal(labels["openclaw.dev/revision"], revision.id);
  assert.equal(
    peer[0].from[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"],
    harness.metadata.namespace,
  );
  const stable = async () => {
    const live = await select();
    assert.equal(live.harness.metadata.uid, harness.metadata.uid);
    assert.equal(live.gateway.metadata.uid, gateway.metadata.uid);
    assert.deepEqual(
      live.harness.status.containerStatuses.map((c) => c.containerID),
      harness.status.containerStatuses.map((c) => c.containerID),
    );
    assert.equal(record(await api("GET", agentPath)).activeRevisionId, revision.id);
  };
  /** @param {string[]} command */
  async function execWithdrawalProbe(...command) {
    const { name, namespace, uid } = harness.metadata;
    assert.equal((await resource("pod", name, "-n", namespace)).metadata.uid, uid);
    lifecycle?.admit();
    const { stdout } = await kubectlWithTimeout(
      10_000,
      "exec",
      name,
      "-n",
      namespace,
      "-c",
      "agent",
      "--",
      ...command,
    );
    return stdout;
  }
  /** @param {string} dir @param {string} head */
  async function withdrawalBarrierPath(dir, head) {
    const match = /^skipper-([a-f0-9]{16})$/.exec(dir);
    assert.ok(match);
    assert.match(head, /^[a-f0-9]{40}$/);
    const checkout = join(workspaceRoot, dir);
    const actual = await execWithdrawalProbe(
      "sh",
      "-c",
      'cd "$1" && test "$(git rev-parse --show-toplevel)" = "$(pwd -P)" && git rev-parse --verify HEAD',
      "sh",
      checkout,
    );
    assert.equal(
      actual.trim(),
      head,
      "operator must see the checkout that the native command just modified",
    );
    return join(checkout, ".oce-git-withdrawal-" + match[1]);
  }
  /** @param {string} path @param {"ready" | "release"} operation */
  async function withdrawalBarrier(path, operation) {
    assert.match(
      path,
      /^\/home\/node\/workspace\/skipper-([a-f0-9]{16})\/\.oce-git-withdrawal-\1$/,
    );
    const stdout = await execWithdrawalProbe(
      "sh",
      "-c",
      'if [ -d "$1/ready" ] && [ ! -L "$1/ready" ]; then if [ "$2" = release ]; then : > "$1/release" || exit; fi; printf "ready\\n"; fi',
      "sh",
      path,
      operation,
    );
    return stdout === "ready\n";
  }
  const gatewayTarget = (target) => [
    target.metadata.name,
    "-n",
    target.metadata.namespace,
    "-c",
    "gateway",
    "--",
  ];
  const enter = (target, ...args) => {
    lifecycle?.admit();
    return kc("exec", ...gatewayTarget(target), ...args);
  };
  const sessionKey = "agent:main:skipper-acceptance-" + id;
  // JSON DeleteOptions makes the UID a server-side precondition. A concurrent
  // replacement between the read and the DELETE cannot be deleted by name.
  const assertCluster = async () => assert.equal(await uid(), clusterUID);
  async function deleteOwnedPod(pod) {
    await assertCluster();
    const { name, namespace, uid: podUID } = pod.metadata;
    for (const value of [name, namespace]) {
      assert.match(value, /^[a-z0-9][a-z0-9.-]{0,252}$/u);
    }
    assert.match(podUID, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
    lifecycle?.admit();
    const deletion = kubectlWithTimeout(
      20_000,
      "delete",
      "--raw=/api/v1/namespaces/" + namespace + "/pods/" + name,
      "-f",
      "-",
    );
    deletion.child.stdin.on("error", () => {});
    deletion.child.stdin.end(
      JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid: podUID } }),
    );
    await deletion;
  }
  // The prepared-repository thread profile includes these two read-only paths even when no
  // plugins are selected. Observe the actual Agent as its normal UID, without reading any file.
  await checkpoint("observe-installed-agent-readonly-skill-directories");
  const skillPaths = await kc(
    "exec",
    harness.metadata.name,
    "-n",
    harness.metadata.namespace,
    "-c",
    "agent",
    "--",
    "node",
    "-e",
    `
      const {accessSync, constants, realpathSync, statSync} = require("node:fs");
      const root = "/home/node/openclaw-runtime-assets/plugin-skills";
      const alias = "/home/node/.openclaw/plugin-skills";
      if (process.getuid() === 0 || !statSync(root).isDirectory() || realpathSync(alias) !== realpathSync(root)) {
        throw Error("expected read-only thread skill directory unavailable");
      }
      accessSync(alias, constants.R_OK | constants.X_OK);
      console.log("readable");
    `,
  );
  assert.equal(skillPaths.trim(), "readable");
  await checkpoint("deployed-revision-gateway-and-harness-ready", {
    agentId: agent.id,
    revisionId: revision.id,
    seccomp,
  });
  const originalPods = { gateway, harness };
  const chat = (marker, gatewayChatPhase, target = originalPods) =>
    sendSkipperChat({
      gatewayChatPhase,
      marker,
      sessionKey,
      enter: (...args) => enter(target.gateway, ...args),
      modelEvents,
      checkpoint,
      runtimeLogs: (since) =>
        Promise.all(
          [
            [target.gateway, "gateway"],
            [target.harness, "agent"],
          ].map(([pod, container]) =>
            kubectlWithTimeout(
              10_000,
              "logs",
              pod.metadata.name,
              "-n",
              pod.metadata.namespace,
              "-c",
              container,
              "--since-time=" + since,
              "--tail=200",
              "--limit-bytes=65536",
            ).then(({ stdout }) => stdout),
          ),
        ),
    });
  const requestChat = async (targets, prompt, key, peer = "") => {
    const { name, namespace, uid: targetUID } = targets.gateway.metadata;
    assert.equal((await resource("pod", name, "-n", namespace)).metadata.uid, targetUID);
    const snapshot = () => modelEvents(AbortSignal.timeout(10_000));
    const before = await snapshot();
    const reply = await runSkipperOperation("gateway-exec", () =>
      enter(
        targets.gateway,
        "node",
        "-e",
        `(${inGateway.toString()})(process.argv[1], process.argv[2], undefined, false, process.argv[3])`,
        prompt,
        key,
        peer,
      ),
    );
    const events = modelEventWindow(before, await snapshot());
    assert.ok(events, "a stable model event window is required");
    return { ...JSON.parse(reply), events };
  };
  const native = async (marker, targetGateway) => {
    // The observer can exceed Linux's per-argument limit. Send its source over stdin
    // and keep the marker and expected commands in their normal node -e positions.
    const observation = kubectl(
      "exec",
      "-i",
      ...gatewayTarget(targetGateway),
      "node",
      "-e",
      'require("node:vm").runInThisContext(require("node:fs").readFileSync(0, "utf8"))',
      marker,
      "[]",
    );
    // kubectl can close the pipe early; its exit status reports the failure.
    observation.child.stdin.on("error", () => {});
    observation.child.stdin.end(codexRepositoryEvidenceScript);
    const t = parseNativeObservation((await observation).stdout);
    assert.equal(t.status, "completed");
    assert.equal(
      t.commands.length,
      1,
      "exactly one native command on this Agent turn; never replay",
    );
    const [command] = t.commands;
    assert.ok(command);
    assert.equal(command.status, "completed");
    assert.equal(command.exitCode, 0, "native command failed on the Agent");
    assert.ok(t.threadId && t.turnId);
    return { ...command, threadId: t.threadId, turnId: t.turnId };
  };
  const modelEvents = async (signal) =>
    (await exec("docker", ["logs", modelContainer], { maxBuffer: 8 * 1024 * 1024, signal })).stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const event = JSON.parse(line);
        assert.ok(event && !Array.isArray(event) && typeof event.event === "string");
        assert.ok(event.event !== "request" || typeof event.turn === "boolean");
        return event;
      });
  const controlFile = join(modelDirectory, "skipper-command.json");
  const sendScript = async (cmd, label, target = originalPods) => {
    const marker = "skipper-" + randomUUID();
    const text = JSON.stringify({ cmd, id: marker, expiresAt: Date.now() + 170_000 });
    await runSkipperOperation("command-input", async () => {
      lifecycle?.admit();
      await writeFile(controlFile + ".next", text, { mode: 0o644 });
      await chmod(controlFile + ".next", 0o644);
      lifecycle?.admit();
      await rename(controlFile + ".next", controlFile);
    });
    await checkpoint("native-command-started", { label });
    const reply = await runSkipperOperation("gateway-chat", () =>
      chat(marker, "native-git", target),
    );
    const expected = "SKIPPER_COMPUTE_DONE_" + marker;
    if (reply !== expected) {
      // Only counts and booleans leave the private journey log. Diagnostics must not
      // replace the completion assertion if the model log or ledger is unavailable.
      const observations = await modelEvents(AbortSignal.timeout(10_000))
        .then((events) => (events.length ? events.filter((e) => e.id === marker) : undefined))
        .catch(() => undefined);
      await checkpoint("native-command-completion-mismatch", {
        modelDiagnosticsAvailable: observations !== undefined,
        ...(observations === undefined
          ? {}
          : {
              modelRequests: observations.filter((e) => e.event === "skipper-native-request")
                .length,
              modelResults: observations.filter((e) => e.event === "skipper-native-result").length,
              nativePolls: observations.filter((e) => e.event === "skipper-native-poll").length,
              nativeStatus: observations.at(-1)?.status,
              nativeExitCode: observations.at(-1)?.exitCode,
              nativeSessionPresent: observations.at(-1)?.sessionPresent,
              markerSeen: observations.some(
                (e) => e.event === "skipper-native-result" && e.markerSeen === true,
              ),
            }),
      }).catch(() => {});
    }
    assert.equal(reply, expected);
    const completed = await runSkipperOperation("native-observation", () =>
      native(marker, target.gateway),
    );
    const observations = (
      await runSkipperOperation("model-observation", () => modelEvents())
    ).filter((e) => e.id === marker);
    assert.deepEqual(
      observations.filter((e) => e.event !== "skipper-native-poll").map((e) => e.event),
      ["skipper-native-request", "skipper-native-result"],
    );
    assert.equal(observations.at(-1).markerSeen, true);
    await checkpoint("native-command-and-model-observed", {
      label,
      commitShas: completed.commitShas,
      threadId: completed.threadId,
      turnId: completed.turnId,
    });
    await runSkipperOperation("command-cleanup", () => {
      lifecycle?.admit();
      return unlink(controlFile);
    });
    return completed;
  };
  async function ordinaryChat(label, gatewayChatPhase) {
    const nonce = "OCE_SMOKE_" + randomUUID();
    assert.equal(await chat(nonce, gatewayChatPhase), nonce);
    const matches = (await modelEvents()).filter(
      (e) => e.event === "turn-answered" && e.text === nonce && e.status === 200,
    );
    assert.equal(matches.length, 1, "one actual synthetic provider answer for the ordinary chat");
    await stable();
    await checkpoint(label + "-verified", {
      agent: agent.id,
      revision: revision.id,
      gateway: gateway.metadata.uid,
      harness: harness.metadata.uid,
    });
  }
  return {
    api,
    agentPath,
    revision,
    agent,
    namespaceId,
    query,
    checkpoint,
    stable,
    sendScript,
    ordinaryChat,
    withdrawalBarrier,
    withdrawalBarrierPath,
    coldRecovery: {
      system,
      stopTimeoutMs: STOP_PHASE_TIMEOUT_MS / 2,
      observeAgentStop,
      originalPods,
      sessionKey,
      resource,
      pods,
      kc,
      deleteOwnedPod,
      assertCluster,
      mutateKubectl: (...args) => {
        lifecycle?.admit();
        return kc(...args);
      },
      requestChat,
      waitForDeployment,
      select,
      brokerIngress,
    },
  };
}

// A complete prefix from the same model process bounds this single chat. A generic
// turn alone cannot distinguish its request from another turn in the same window.
function modelEventWindow(before, after) {
  const valid = (events) =>
    Array.isArray(events) &&
    events.every(
      (event) =>
        typeof event?.event === "string" &&
        (event.event !== "request" || typeof event.turn === "boolean"),
    );
  if (
    !valid(before) ||
    !valid(after) ||
    !before.some((event) => event.event === "listening") ||
    !isDeepStrictEqual(after.slice(0, before.length), before)
  ) {
    return undefined;
  }
  const window = after.slice(before.length);
  return window.some((event) => event.event === "listening") ? undefined : window;
}

function modelRequestObservation(before, after, gatewayChatPhase, marker) {
  const matches = (event) =>
    gatewayChatPhase === "native-git"
      ? event.event === "skipper-native-request" && event.id === marker
      : event.event === "turn-answered" && event.status === 200 && event.text === marker;
  const window = modelEventWindow(before, after);
  if (!marker || !window || before.some(matches)) {
    return "unavailable";
  }
  if (window.some(matches)) {
    return "observed";
  }
  // A connection, failed handshake, or prewarm need not carry a model turn.
  return window.every(
    (event) =>
      (event.event === "request" && event.turn === false) ||
      ["connection", "secure", "tls-error", "prewarm", "turn-closed"].includes(event.event),
  )
    ? "none-in-window"
    : "unavailable";
}

// Called only after the request observation verified both snapshots and their common prefix.
function modelFixtureSelectedTerminalSuccess(before, after, marker) {
  if (before.some((event) => event.id === marker)) {
    return false;
  }
  const decisions = after
    .slice(before.length)
    .filter(
      (event) =>
        event.id === marker &&
        ["skipper-native-request", "skipper-native-result"].includes(event.event),
    );
  return (
    decisions.length === 2 &&
    decisions[0].event === "skipper-native-request" &&
    decisions[1].event === "skipper-native-result" &&
    decisions[1].modelFixtureSelectedTerminalSuccess === true
  );
}

export async function sendSkipperChat({
  gatewayChatPhase,
  marker,
  sessionKey,
  enter,
  modelEvents,
  runtimeLogs,
  checkpoint,
}) {
  const snapshot = () => modelEvents(AbortSignal.timeout(10_000)).catch(() => undefined);
  const prompt =
    (gatewayChatPhase === "native-git"
      ? "Perform the authorized disposable private Git task "
      : "Please reply with exactly ") + marker;
  const before = await snapshot();
  const since = new Date().toISOString();
  const invocationId = randomUUID();
  const entryFrame = "\nskipper-gateway-entry:" + invocationId + "\n";
  const text = await runSkipperOperation("gateway-exec", () =>
    enter(
      "node",
      "-e",
      `(${inGateway.toString()})(process.argv[1], process.argv[2], process.argv[3], ${gatewayChatPhase === "native-git"})`,
      prompt,
      sessionKey,
      invocationId,
    ),
  ).catch(async (error) => {
    try {
      const diagnostic = error.openclawCiDiagnostic;
      if (diagnostic?.operation === "gateway-exec") {
        // The same failed exec already carries stderr. Keep only the exact entry observation.
        if (typeof error.stderr === "string" && error.stderr.includes(entryFrame)) {
          error.openclawCiDiagnostic = { ...diagnostic, helperEntered: true };
        }
        if (
          gatewayChatPhase === "native-git" &&
          modelRequestObservation(before, await snapshot(), gatewayChatPhase, marker) === "observed"
        ) {
          error.openclawCiDiagnostic = {
            ...error.openclawCiDiagnostic,
            modelRequestObservation: "observed",
          };
        }
      }
    } catch {
      // Optional evidence must preserve even a frozen or unusual rejection.
    }
    throw error;
  });
  const {
    status,
    category,
    content,
    gatewayTransportCause,
    gatewayListener,
    gatewayFetchElapsedMs,
  } = JSON.parse(text);
  if (status === 200 && category === undefined) {
    return content;
  }

  // Attach only closed observations to this rejection. A later ledger row or
  // another failing turn in the same chat phase cannot supply its evidence.
  const [after, runtimeSignal] = await Promise.all([
    snapshot(),
    runtimeLogs(since).then(
      (logs) => {
        const raw = logs.join("\n");
        if (/fs sandbox helper|bwrap:.*(?:permission denied|operation not permitted)/i.test(raw)) {
          return "thread-filesystem-sandbox-denied";
        }
        if (/thread\/start|failed to start.*thread/i.test(raw)) {
          return "thread-start";
        }
        if (
          /websocket.*failed|tls.*failed|certificate verify failed|unable to get local issuer/i.test(
            raw,
          )
        ) {
          return "model-transport";
        }
        return "no-known-signal";
      },
      () => "logs-unavailable",
    ),
  ]);
  const observation = modelRequestObservation(before, after, gatewayChatPhase, marker);
  const failure = Object.assign(new Error("Gateway chat failed"), {
    openclawCiDiagnostic: skipperOperationDiagnostic({
      kind: "skipper-operation",
      operation: "gateway-chat",
      gatewayChatPhase,
      gatewayCategory: category,
      gatewayTransportCause,
      gatewayListener,
      gatewayFetchElapsedMs,
      httpStatus: status,
      runtimeSignal,
      modelRequestObservation: observation,
      modelFixtureSelectedTerminalSuccess:
        gatewayChatPhase === "native-git" &&
        category === "transport" &&
        status === 0 &&
        observation === "observed" &&
        modelFixtureSelectedTerminalSuccess(before, after, marker),
    }),
  });
  await checkpoint("gateway-chat-refused", {
    httpStatus: status,
    category,
    runtimeSignal,
    modelRequestObservation: observation,
  }).catch(() => {});
  throw failure;
}

// Use the installed Agent Gateway, as a user of that Agent would. Never exec Git on the host.
export async function inGateway(
  prompt,
  sessionKey,
  invocationId,
  measureNativeGit = false,
  peerInput = "",
) {
  if (invocationId) {
    // Build the frame here so an error echoing the exec arguments cannot supply it.
    process.stderr.write("\nskipper-gateway-entry:" + invocationId + "\n");
  }
  if (!process.env.OPENCLAW_GATEWAY_PASSWORD) {
    process.stdout.write(JSON.stringify({ status: 0, category: "gateway-credential-unavailable" }));
    return;
  }
  const origin = "http://127.0.0.1:" + (process.env.OPENCLAW_GATEWAY_PORT || 8080);
  const live = () =>
    fetch(origin + "/healthz", {
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    }).then(
      async (response) => {
        await response.body?.cancel();
        return response.status === 200;
      },
      () => false,
    );
  const peer = peerInput ? JSON.parse(peerInput) : undefined;
  async function appServer() {
    if (process.env.APP_SERVER_URL !== peer.url) {
      return "wrong-peer";
    }
    const { connect } = await import("node:net");
    const url = new URL(peer.url);
    return new Promise((resolve) => {
      const socket = connect({ host: url.hostname, port: Number(url.port), family: 4 });
      let matched = false;
      socket.once("lookup", (error, address) => {
        matched = !error && address === peer.ip;
      });
      const done = (status) => {
        socket.destroy();
        resolve(matched ? status : "wrong-address");
      };
      socket.once("connect", () => done("connected"));
      socket.once("error", (error) =>
        done(error.code === "ECONNREFUSED" || error.code === "ETIMEDOUT" ? error.code : "other"),
      );
      socket.setTimeout(3_000, () => done("timeout"));
    });
  }
  const before = peer ? await Promise.all([live(), appServer()]) : undefined;
  const fetchStartedMs = measureNativeGit ? performance.now() : undefined;
  const signal = AbortSignal.timeout(170_000);
  let res;
  try {
    res = await fetch(origin + "/v1/chat/completions", {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        authorization: "Bearer " + process.env.OPENCLAW_GATEWAY_PASSWORD,
        "content-type": "application/json",
        "x-openclaw-session-key": sessionKey,
      },
      body: JSON.stringify({
        model: "openclaw/default",
        stream: false,
        messages: [{ role: "user", content: prompt }],
      }),
    });
  } catch (error) {
    const elapsedMs =
      fetchStartedMs === undefined ? undefined : Math.floor(performance.now() - fetchStartedMs);
    const category = signal.aborted && error === signal.reason ? "client-deadline" : "transport";
    let gatewayTransportCause;
    if (category === "transport") {
      const code = error?.cause?.code ?? error?.code;
      switch (code) {
        case "UND_ERR_SOCKET":
          gatewayTransportCause = "socket-closed";
          break;
        case "ECONNRESET":
          gatewayTransportCause = "connection-reset";
          break;
        case "UND_ERR_HEADERS_TIMEOUT":
          gatewayTransportCause = "headers-timeout";
          break;
      }
    }
    let gatewayListener;
    if (measureNativeGit && gatewayTransportCause === "socket-closed" && !signal.aborted) {
      gatewayListener = "unavailable";
      const port = process.env.OPENCLAW_GATEWAY_PORT || "8080";
      if (/^[0-9]+$/.test(port)) {
        const probe = new AbortController();
        try {
          // Any response headers establish that the listener answered.
          await fetch("http://127.0.0.1:" + port + "/readyz", {
            redirect: "manual",
            signal: AbortSignal.any([signal, probe.signal, AbortSignal.timeout(500)]),
          });
          gatewayListener = "responding";
        } catch (probeError) {
          if (probeError?.cause?.code === "ECONNREFUSED") {
            gatewayListener = "unreachable";
          }
        } finally {
          probe.abort();
        }
      }
    }
    // Fetch can reject a refused redirect as an unclassified transport error.
    const timingEligible = category === "client-deadline" || gatewayTransportCause !== undefined;
    process.stdout.write(
      JSON.stringify({
        status: 0,
        category,
        gatewayListener,
        gatewayTransportCause:
          category === "transport" ? (gatewayTransportCause ?? "other") : undefined,
        ...(timingEligible && elapsedMs !== undefined && elapsedMs >= 0 && elapsedMs <= 240_000
          ? { gatewayFetchElapsedMs: elapsedMs }
          : {}),
      }),
    );
    return;
  }
  let raw;
  try {
    raw = await res.text();
  } catch {
    process.stdout.write(JSON.stringify({ status: res.status, category: "response-body" }));
    return;
  }
  if (peer) {
    let errorEnvelope = false;
    let content;
    try {
      const body = JSON.parse(raw);
      errorEnvelope =
        res.headers.get("content-type")?.startsWith("application/json") === true &&
        typeof body?.error?.type === "string" &&
        typeof body?.error?.message === "string";
      if (res.ok && typeof body?.choices?.[0]?.message?.content === "string") {
        content = body.choices[0].message.content;
      }
    } catch {
      // A decoder failure cannot satisfy this cold observation.
    }
    process.stdout.write(
      JSON.stringify({
        status: res.status,
        errorEnvelope,
        content,
        before,
        after: await Promise.all([live(), appServer()]),
      }),
    );
    return;
  }

  // Only allowlisted categories can leave the receiver on failure; bodies may carry secrets.
  if (!res.ok) {
    const category =
      [
        [/unauthori[sz]ed|invalid.*password|authentication|invalid.*token/i, "authentication"],
        [/forbidden|permission|scope/i, "permission"],
        [/workspace|eacces|read.only/i, "workspace"],
        [/app.?server|codex|guardian/i, "agent-runtime"],
        [/timeout|timed out|deadline/i, "timeout"],
        [/unavailable|no route|econn|refused/i, "unavailable"],
      ].find(([pattern]) => pattern.test(raw))?.[1] ?? "unclassified";
    process.stdout.write(JSON.stringify({ status: res.status, category }));
    return;
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    process.stdout.write(JSON.stringify({ status: res.status, category: "response-json" }));
    return;
  }
  process.stdout.write(
    JSON.stringify({ status: res.status, content: body?.choices?.[0]?.message?.content }),
  );
}
