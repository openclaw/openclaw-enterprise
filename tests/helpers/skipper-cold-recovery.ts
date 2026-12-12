import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import { entries, hasPodIdentity, readString, record } from "./egress-observation-values.ts";

const materialInit = "prepare-repository-material";
const materialGeneration = "openclaw.dev/repository-material-generation";
const workloadRole = "openclaw.dev/workload-role";
const revisionLabel = "openclaw.dev/revision";
const workerDeployment = "openclaw-enterprise-worker";

export const skipperColdRecoveryProof = [
  "cold-explicit-removal-confirmed-before-deadline",
  "cold-worker-replaced-and-original-harness-chat-confirmed",
  "cold-original-harness-replacement-observed",
  "cold-git-free-successor-confirmed",
] as const;

type Pod = ReturnType<typeof pod>;
type Targets = { gateway: Pod; harness: Pod };
type Session = { admission_id: string; session_id: string };
type Journey = {
  lifecycle: ReturnType<typeof coldLifecycle>;
  coldRecovery: {
    system: string;
    stopTimeoutMs: number;
    observeAgentStop: (
      label: string,
      readAgent: () => Promise<Record<string, unknown>>,
      readPods: () => Promise<unknown[]>,
      options: { timeout: number },
    ) => Promise<void>;
    originalPods: { gateway: unknown; harness: unknown };
    sessionKey: string;
    resource: (...args: string[]) => Promise<unknown>;
    pods: () => Promise<unknown>;
    kc: (...args: string[]) => Promise<string>;
    deleteOwnedPod: (target: Pod) => Promise<void>;
    assertCluster: () => Promise<void>;
    mutateKubectl: (...args: string[]) => Promise<string>;
    requestChat: (
      targets: Targets,
      prompt: string,
      sessionKey: string,
      peer?: string,
    ) => Promise<unknown>;
    waitForDeployment: (revisionId: string) => Promise<unknown>;
    select: (revisionId: string) => Promise<{ gateway: unknown; harness: unknown }>;
    brokerIngress: () => Promise<unknown>;
  };
  api: (method: string, path: string, body?: unknown, status?: number) => Promise<unknown>;
  query: (sql: string, params: readonly string[]) => Promise<{ rows: unknown[] }>;
  checkpoint: (phase: string, details: Record<string, unknown>) => Promise<void>;
  stable: () => Promise<void>;
  ordinaryChat: (label: string, phase: string) => Promise<void>;
  waitFor: <T>(
    description: string,
    sample: () => Promise<T | undefined>,
    timeoutMs?: number,
  ) => Promise<T>;
  sendScript: (
    script: string,
    label: string,
    targets: Targets,
  ) => Promise<{ commitShas: string[] }>;
  agent: { id: string };
  agentPath: string;
  revision: { id: string; configurationId: unknown; harness: unknown; harnessAuth: unknown };
  namespaceId: string;
  deadlines: { admitted: number; broker: number };
  assertBeforeDeadline: () => Promise<{ admitted: number; broker: number }>;
  repository: string;
  checkoutHead: string;
  repositoryRef: string;
  originalProjection: Awaited<ReturnType<typeof captureSkipperProjection>>;
  session: Session;
  origin: () => Promise<unknown>;
  expectedOrigin: unknown;
  uses: () => Promise<unknown>;
  expectedPermits: number;
};

function pod(value: unknown) {
  assert.ok(hasPodIdentity(value));
  return {
    metadata: { ...value.metadata, namespace: readString(record(value.metadata).namespace) },
    spec: record(value.spec),
    status: record(value.status),
  };
}

function ready(p: Pod) {
  return entries(p.status.conditions).some(
    (item) => item.type === "Ready" && item.status === "True",
  );
}

function controller(metadata: unknown, kind: string) {
  const owners = entries(record(metadata).ownerReferences).filter(
    (ref) => ref.controller === true && ref.kind === kind,
  );
  assert.equal(owners.length, 1, "expected exactly one controller owner");
  return { name: readString(owners[0]!.name), uid: readString(owners[0]!.uid) };
}

export const coldMinutes = { admission: 62, test: 68, file: 76, runner: 80 };
const minute = 60_000;

export function readFiniteDeadline(
  value: unknown,
  durationSeconds: number,
  admitted: number,
  now = Date.now(),
) {
  const row = record(value);
  const readInteger = (field: string) => {
    const text = readString(row[field]);
    assert.match(text, /^[1-9][0-9]{0,15}$/u);
    const integer = Number(text);
    assert.ok(Number.isSafeInteger(integer));
    return integer;
  };
  // The asynchronous Worker clips whole seconds. PostgreSQL retains the full
  // admitted absolute deadline, while the broker can shorten that absolute expiry.
  assert.ok(readInteger("duration_seconds") <= durationSeconds);
  const stored = readInteger("deadline_wall_ms");
  const broker = readInteger("broker_deadline_wall_ms");
  assert.equal(stored, admitted);
  assert.equal(row.before_deadline, true, "finish withdrawal and warm chat before broker expiry");
  assert.ok(now < broker && broker <= admitted && admitted <= now + durationSeconds * 1_000);
  return { admitted, broker };
}

export function coldLifecycle(testSignal: AbortSignal) {
  const deadline = Date.now() + coldMinutes.admission * minute;
  const signal = AbortSignal.any([testSignal, AbortSignal.timeout(coldMinutes.admission * minute)]);
  let closed = false;
  let complete = false;
  const admit = (requiredMs = 0) => {
    signal.throwIfAborted();
    assert.ok(!closed && Date.now() + requiredMs < deadline, "cold operation exceeds its budget");
  };
  return {
    signal,
    admit,
    finish() {
      admit();
      complete = true;
    },
    close() {
      closed = true;
      // The operator reconciles interrupted work before any cleanup.
      return complete;
    },
  };
}

export function readSkipperProjection(target: unknown, repositoryRef: string, sessionId: string) {
  const p = pod(target);
  const initializer = entries(p.spec.initContainers).find((item) => item.name === materialInit);
  assert.ok(Array.isArray(initializer?.args), "expected the original repository initializer");
  const descriptor = record(JSON.parse(readString(initializer.args[1])));
  const manifest = record(descriptor.manifest);
  const generation = readString(record(record(p.metadata).annotations)[materialGeneration]);
  assert.match(generation, /^[a-f0-9]{64}$/u);
  assert.equal(manifest.generation, generation);
  const bindings = entries(manifest.bindings);
  const binding = bindings[0]!;
  assert.equal(bindings.length, 1);
  assert.equal(binding.repositoryRef, repositoryRef);
  assert.equal(binding.sessionId, sessionId);
  const deadline = binding.deadlineWallMs;
  assert.ok(typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > 0);
  const projection = entries(p.spec.volumes).find(
    (v) => v.name === "repository-material-projection",
  );
  const sources = entries(record(projection?.projected).sources);
  assert.equal(sources.length, 1);
  const secret = readString(record(sources[0]!.secret).name);
  assert.ok(secret.length > 0);
  const inputSha = createHash("sha256")
    .update(JSON.stringify([initializer.image, initializer.command, initializer.args, projection]))
    .digest("hex");
  return { generation, deadline, secret, inputSha };
}

type ProjectionIdentity = {
  namespaceId: string;
  agentId: string;
  revisionId: string;
  repositoryRef: string;
  sessionId: string;
};

export function readSkipperProjectionUID(
  output: string,
  identity: ProjectionIdentity,
  deadline: number,
) {
  const [uid, ...fields] = output.trim().split("\t");
  assert.match(uid ?? "", /^[a-f0-9-]{36}$/u);
  assert.deepEqual(fields, [
    "true",
    "session",
    identity.namespaceId,
    identity.agentId,
    identity.revisionId,
    identity.repositoryRef,
    identity.sessionId,
    String(deadline),
  ]);
  return uid!;
}

export async function captureSkipperProjection(
  kc: Journey["coldRecovery"]["kc"],
  value: unknown,
  identity: ProjectionIdentity,
) {
  const harness = pod(value);
  const projection = readSkipperProjection(harness, identity.repositoryRef, identity.sessionId);
  // Project only identity fields through kubectl. Secret data never enters this test.
  const fields = [
    ".metadata.uid",
    ".immutable",
    'index .metadata.labels "openclaw.dev/repository-material"',
    ...[
      "namespace-id",
      "agent-id",
      "revision-id",
      "repository-ref",
      "repository-session-id",
      "repository-deadline",
    ].map((key) => 'index .metadata.annotations "openclaw.dev/' + key + '"'),
  ];
  const output = await kc(
    "get",
    "secret",
    projection.secret,
    "-n",
    harness.metadata.namespace,
    "-o",
    "go-template=" + fields.map((field) => "{{" + field + "}}").join("\t"),
  );
  return {
    ...projection,
    secretUID: readSkipperProjectionUID(output, identity, projection.deadline),
  };
}

export function assertColdStop(workRows: unknown[], auditRows: unknown[], revisionId: string) {
  assert.equal(workRows.length, 1, "expected one Stop work row for this Agent");
  const work = record(workRows[0]);
  assert.equal(work.state, "succeeded");
  assert.equal(work.reason_code, "RECONCILE_SUCCEEDED");
  const actor = readString(work.actor_id);
  assert.ok(actor.length > 0, "expected the Stop actor");
  assert.deepEqual(auditRows, [
    { actor_id: actor, outcome: "success", reason_code: "AGENT_STOPPED", revision_id: revisionId },
  ]);
}

function assertModelAnswer(answer: unknown, expected: string) {
  assert.equal(record(answer).status, 200, "the installed Gateway must return success");
  assert.ok(
    record(answer).content === expected,
    "Gateway response does not match the model evidence",
  );
}

export function skipperRetainedCheckoutHead(repository: string) {
  const directory = /^fixture\/(skipper-[a-f0-9]{16})$/u.exec(repository)?.[1];
  assert.ok(directory);
  return "git -C /home/node/workspace/" + directory + " rev-parse --verify HEAD";
}

export function gitFreeSkipperProbe(system: string, repository: string, ip: string) {
  assert.match(system, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u);
  assert.match(repository, /^fixture\/skipper-[a-f0-9]{16}$/u);
  assert.ok(isIPv4(ip));
  const host = "git." + system + ".svc.cluster.local";
  const canonical = "https://github.com/" + repository + ".git";
  const broker = "https://" + host + "/" + repository + ".git";
  // Verify the actual native sandbox can neither open AF_INET nor use Git to
  // reach the selected fixture. No Kubernetes packet enforcement is inferred.
  return [
    "set -eu; set +x",
    `test "$(git ls-remote --get-url ${canonical})" = ${canonical}`,
    `test "$(git ls-remote --get-url ${broker})" = ${broker}`,
    "python3 - <<'SKIPPER_SOCKET'",
    "import errno",
    "import socket",
    "try:",
    "    with socket.socket(socket.AF_INET, socket.SOCK_STREAM):",
    "        raise SystemExit('native IPv4 unexpectedly available')",
    "except OSError as error:",
    "    if error.errno != errno.EPERM:",
    "        raise",
    "SKIPPER_SOCKET",
    "(set +e; LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_TRACE_REDACT=1 GIT_TRACE_CURL=1 GIT_TRACE_CURL_NO_DATA=1",
    " export LC_ALL GIT_TERMINAL_PROMPT GIT_TRACE_REDACT GIT_TRACE_CURL GIT_TRACE_CURL_NO_DATA;",
    ` timeout -k 2 12 git -c http.followRedirects=false -c http.curloptResolve=${host}:443:${ip} ls-remote --exit-code ${broker} HEAD;`,
    ` printf '\nskipper-git-exit=%s\n' "$?") 2>&1 | awk -v host='${host}' -v ip='${ip}' '`,
    '/Added .* to DNS cache/ { if (index($0, "Added " host ":443:" ip " to DNS cache")) bound++ }',
    '/== Info: Failed to connect to / { if (index($0, "Failed to connect to " host " port 443") && index($0, "connect to server")) denied++ }',
    "/ Trying |Connected to|CONNECT tunnel|Send header|Recv header|SSL certificate|Could not resolve|SSL connect/ { bad++ }",
    "/^skipper-git-exit=128$/ { failed++ }",
    "END {exit !(bound == 1 && denied == 1 && failed == 1 && !bad)}'",
  ].join("\n");
}

function containerId(target: Pod, name: string) {
  const container = entries(target.status.containerStatuses).find((entry) => entry.name === name);
  const id = readString(container?.containerID);
  assert.ok(id.length > 0);
  return id;
}

export function qualifiedColdChat(value: unknown) {
  const chat = record(value);
  const noAppServer = (probe: unknown) =>
    Array.isArray(probe) &&
    probe[0] === true &&
    ["ECONNREFUSED", "ETIMEDOUT", "timeout"].some((code) => probe[1] === code);
  return (
    chat.status === 500 &&
    chat.errorEnvelope === true &&
    noAppServer(chat.before) &&
    noAppServer(chat.after) &&
    Array.isArray(chat.events) &&
    chat.events.every((value) => {
      const event = record(value);
      return (
        (event.event === "request" && event.turn === false) ||
        ["connection", "secure", "tls-error", "prewarm", "turn-closed"].some(
          (name) => event.event === name,
        )
      );
    })
  );
}

export async function proveSkipperColdRecovery(journey: Journey) {
  const {
    coldRecovery: cold,
    api,
    agent,
    agentPath,
    revision,
    namespaceId,
    session,
    checkpoint,
    deadlines,
    query,
    waitFor,
    lifecycle,
  } = journey;
  const deadline = deadlines.admitted;
  const original: Targets = {
    gateway: pod(cold.originalPods.gateway),
    harness: pod(cold.originalPods.harness),
  };
  const { name: harnessName, namespace: harnessNs, uid: harnessUID } = original.harness.metadata;
  const { uid: gatewayUID } = original.gateway.metadata;
  const { secretUID, ...projection } = journey.originalProjection;
  const projectionIdentity = {
    namespaceId,
    agentId: agent.id,
    revisionId: revision.id,
    repositoryRef: journey.repositoryRef,
    sessionId: session.session_id,
  };
  assert.equal(projection.deadline, deadlines.broker);
  const baseline = async () => {
    assert.deepEqual(await journey.origin(), journey.expectedOrigin, "private origin changed");
    assert.equal(
      await journey.uses(),
      journey.expectedPermits,
      "withdrawn admission issued a permit",
    );
    const { rows } = await query(
      `SELECT s.revision_id, s.admission_id, s.session_id, s.phase, b.state
         FROM occ.repository_session_attempts s
         LEFT JOIN occ.repository_broker_receipts b USING (admission_id, session_id)
        WHERE s.namespace_id=$1 AND s.agent_id=$2`,
      [namespaceId, agent.id],
    );
    assert.deepEqual(rows, [
      {
        revision_id: revision.id,
        admission_id: session.admission_id,
        session_id: session.session_id,
        phase: "disposed",
        state: "disposed",
      },
    ]);
  };
  await baseline();
  await checkpoint(skipperColdRecoveryProof[0], {
    deadline,
    projectionDeadline: projection.deadline,
  });

  const memoryId = randomUUID();
  const memory = "SKIPPER_REMEMBER_" + memoryId;
  const suffix = createHash("sha256").update(agent.id).digest("hex").slice(0, 12);
  const service = "agent-" + suffix;
  const appServerService = async () => {
    const live = record(await cold.resource("service", service, "-n", harnessNs));
    const spec = record(live.spec);
    const ip = readString(spec.clusterIP);
    assert.ok(isIPv4(ip));
    assert.equal(spec.type, "ClusterIP");
    assert.ok(
      entries(spec.ports).some(({ port, protocol }) => port === 18790 && protocol === "TCP"),
    );
    return { ip, uid: readString(record(live.metadata).uid) };
  };
  const appService = await appServerService();
  const peer = JSON.stringify({ url: `ws://${service}.${harnessNs}.svc:18790`, ip: appService.ip });
  const seed = record(await cold.requestChat(original, memory, cold.sessionKey, peer));
  assertModelAnswer(seed, "SKIPPER_SEED_ACK");
  assert.deepEqual(seed.before, [true, "connected"]);
  assert.deepEqual(seed.after, [true, "connected"]);
  assert.equal(
    entries(seed.events).filter(
      (event) => event.event === "skipper-conversation-seed" && event.id === memoryId,
    ).length,
    1,
  );
  const recall = async (targets: Targets, key: string, expected: string) => {
    const id = randomUUID();
    const answer = record(await cold.requestChat(targets, "SKIPPER_RECALL_" + id, key));
    assertModelAnswer(answer, expected);
    const results = entries(answer.events).filter(
      (event) => event.event === "skipper-conversation-recall" && event.id === id,
    );
    assert.equal(results.length, 1, "one live provider readback of conversation context");
    assert.equal(results[0]!.recalled, expected === memory);
  };
  await checkpoint("cold-restart-worker-started", { gatewayUID, harnessUID });
  lifecycle.admit(6 * minute);
  const worker = await restartWorker(cold, waitFor);
  await journey.ordinaryChat("cold-warm-chat-after-worker-restart", "after-withdrawal");
  assert.deepEqual(await journey.assertBeforeDeadline(), deadlines);
  await baseline();
  await checkpoint(skipperColdRecoveryProof[1], { ...worker, gatewayUID, harnessUID });

  // Wait for the durable finite deadline and its possibly shorter installed
  // material deadline. The host and this disposable k3d node share wall time.
  await delay(Math.max(0, deadline + 1_000 - Date.now()), undefined, { signal: lifecycle.signal });
  assert.ok(Date.now() > deadline && Date.now() > projection.deadline);
  await journey.stable();
  const storage = (targets: Targets) =>
    Promise.all(
      (
        [
          [targets.gateway, "openclaw-gateway-state"],
          [targets.harness, "openclaw-workspace"],
        ] as const
      ).map(async ([target, name]) => {
        const volume = entries(target.spec.volumes).find((entry) => entry.name === name);
        const claim = readString(record(volume?.persistentVolumeClaim).claimName);
        const metadata = record(
          record(await cold.resource("pvc", claim, "-n", target.metadata.namespace)).metadata,
        );
        const uid = readString(metadata.uid);
        assert.ok(uid.length > 0);
        return { claim, uid, namespace: target.metadata.namespace };
      }),
    );
  const storageBefore = await storage(original);

  const originalParent = controller(original.harness.metadata, "ReplicaSet");
  // Kubernetes rejects a same-name DELETE if this exact UID has already changed.
  await checkpoint("cold-delete-original-harness-started", { harnessUID, deadline });
  lifecycle.admit(6 * minute);
  await cold.deleteOwnedPod(original.harness);
  const replacement = await waitFor("no settled replacement of the expired Harness", async () => {
    const pods = entries(record(await cold.pods()).items).map(pod);
    if (pods.some((entry) => entry.metadata.uid === harnessUID)) {
      return undefined;
    }
    const found = pods.filter(
      ({ metadata }) => record(record(metadata).labels)[workloadRole] === "agent",
    );
    assert.ok(found.length <= 1);
    const harness = found[0];
    if (!harness || record(harness.metadata).deletionTimestamp) {
      return undefined;
    }
    assert.equal(record(record(harness.metadata).labels)[revisionLabel], revision.id);
    assert.deepEqual(controller(harness.metadata, "ReplicaSet"), originalParent);
    assert.equal(harness.metadata.namespace, harnessNs);
    assert.ok(Date.parse(readString(record(harness.metadata).creationTimestamp)) > deadline);
    assert.deepEqual(
      readSkipperProjection(harness, journey.repositoryRef, session.session_id),
      projection,
    );
    const init = entries(harness.status.initContainerStatuses).find(
      (item) => item.name === materialInit,
    );
    const currentExit = record(record(init?.state).terminated).exitCode;
    const previousExit = record(record(init?.lastState).terminated).exitCode;
    assert.equal(ready(harness), false, "the identical initializer cannot start after expiry");
    if ((currentExit ?? previousExit) === 1) {
      const logs = await cold.kc(
        "logs",
        harness.metadata.name,
        "-n",
        harnessNs,
        "-c",
        materialInit,
        "--tail=5",
        ...(currentExit === undefined ? ["--previous"] : []),
      );
      assert.ok(
        logs.includes("Repository credential material initialization failed."),
        "the exact material initializer must account for its exit",
      );
      return harness;
    }
    return undefined;
  });
  const replacedProjection = await captureSkipperProjection(
    cold.kc,
    replacement,
    projectionIdentity,
  );
  assert.deepEqual(
    replacedProjection,
    journey.originalProjection,
    "the original immutable projection must survive",
  );
  const active = record(await api("GET", agentPath));
  assert.equal(active.activeRevisionId, revision.id);
  assert.equal(active.desiredRuntimeState, "running");
  const targets = { gateway: original.gateway, harness: replacement };
  const reply = record(
    await cold.requestChat(targets, "OCE_SMOKE_" + randomUUID(), cold.sessionKey, peer),
  );
  const after = pod(await cold.resource("pod", replacement.metadata.name, "-n", harnessNs));
  assert.equal(after.metadata.uid, replacement.metadata.uid);
  assert.equal(ready(after), false);
  assert.ok(
    qualifiedColdChat(reply),
    "cold chat unqualified: expected Gateway health, decoded error, unavailable peer and zero model turns",
  );
  assert.deepEqual(await appServerService(), appService);
  const gateway = original.gateway;
  const sameGateway = pod(
    await cold.resource("pod", gateway.metadata.name, "-n", gateway.metadata.namespace),
  );
  assert.equal(sameGateway.metadata.uid, gatewayUID);
  assert.equal(containerId(sameGateway, "gateway"), containerId(gateway, "gateway"));
  await baseline();
  await checkpoint(skipperColdRecoveryProof[2], {
    originalHarness: harnessName,
    originalHarnessUID: harnessUID,
    replacementHarnessUID: replacement.metadata.uid,
    secretUID,
    gatewayUID,
    outcome: "expired-material-initializer-refused",
    chatHTTP: reply.status,
  });

  // Use the ordinary same-Agent stop and deploy routes after verifying the
  // saved draft is still Git-free. Wait for exact teardown before admission.
  const stopWork = () =>
    query(
      "SELECT state, reason_code, actor_id FROM occ.controller_work WHERE namespace_id = $1 AND agent_id = $2 AND agent_target = 'stopped'",
      [namespaceId, agent.id],
    );
  const stopAudit = () =>
    query(
      `SELECT actor_id, outcome, details->>'reasonCode' AS reason_code, details->>'revisionId' AS revision_id
       FROM occ.audit_events
       WHERE namespace_id = $1 AND resource_kind = 'agent' AND resource_id = $2
         AND kind = 'mutation' AND action = 'openclaw.agents.lifecycle.stop'`,
      [namespaceId, agent.id],
    );
  assert.equal((await stopWork()).rows.length, 0, "this owned Agent has not been stopped before");
  assert.equal((await stopAudit()).rows.length, 0);
  await checkpoint("cold-stop-predecessor-started", { revisionId: revision.id });
  lifecycle.admit(cold.stopTimeoutMs + minute);
  await api(
    "POST",
    agentPath + "/stop?expectedActiveRevisionId=" + encodeURIComponent(revision.id),
    undefined,
    202,
  );
  await cold.observeAgentStop(
    agent.id,
    async () => record(await api("GET", agentPath)),
    async () => entries(record(await cold.pods()).items),
    { timeout: cold.stopTimeoutMs },
  );
  assertColdStop((await stopWork()).rows, (await stopAudit()).rows, revision.id);
  // Re-read the saved selection checked by the warm journey before posting the
  // ordinary version deployment. An empty draft cannot inherit the old grant.
  const saved = record(await api("GET", agentPath));
  const repositoryAccess = record(saved.repositoryAccess);
  assert.deepEqual(repositoryAccess.repositories ?? [], []);
  assert.equal(saved.id, agent.id);
  assert.equal(saved.configurationId, revision.configurationId);
  await checkpoint("cold-deploy-same-agent-started", { agentId: agent.id });
  lifecycle.admit(23 * minute);
  const successor = record(await api("POST", agentPath + "/deploy", { development: true }, 202));
  const successorId = readString(successor.id);
  assert.notEqual(successorId, revision.id);
  assert.equal(successor.agentId, agent.id);
  assert.equal(successor.configurationId, revision.configurationId);
  assert.deepEqual(successor.harness, revision.harness);
  assert.deepEqual(successor.harnessAuth, revision.harnessAuth);
  assert.equal(successor.repositoryCredentials, undefined);
  await cold.waitForDeployment(successorId);
  const selected = await cold.select(successorId);
  const successorPods = { gateway: pod(selected.gateway), harness: pod(selected.harness) };
  assert.notEqual(successorPods.gateway.metadata.uid, gatewayUID);
  assert.notEqual(successorPods.harness.metadata.uid, replacement.metadata.uid);
  assert.deepEqual(await storage(successorPods), storageBefore);
  for (const [target, containerName] of [
    [successorPods.gateway, "gateway"],
    [successorPods.harness, "agent"],
  ] as const) {
    assert.equal(record(record(target.metadata).annotations)[materialGeneration], undefined);
    assert.ok(
      !entries(target.spec.initContainers).some(
        (item) => typeof item.name === "string" && item.name.startsWith("prepare-repository-"),
      ),
    );
    assert.ok(
      !entries(target.spec.volumes).some(
        (item) => typeof item.name === "string" && item.name.startsWith("repository-material-"),
      ),
    );
    const container = entries(target.spec.containers).find((item) => item.name === containerName);
    assert.ok(container);
    assert.ok(
      !entries(container?.volumeMounts).some(
        (mount) => mount.mountPath === "/run/oce/repository-credentials",
      ),
    );
  }
  await checkpoint("cold-successor-chat-started", { revisionId: successorId });
  await recall(successorPods, "agent:main:skipper-fresh-" + randomUUID(), "SKIPPER_NO_MEMORY");
  await recall(successorPods, cold.sessionKey, memory);
  const brokerService = record(await cold.resource("service", "git", "-n", cold.system));
  assert.equal(
    record(record(brokerService.metadata).annotations)[
      "openclaw.dev/repository-credentials-hostname"
    ],
    "git." + cold.system + ".svc.cluster.local",
  );
  const brokerIP = readString(record(brokerService.spec).clusterIP);
  const deniedGit = gitFreeSkipperProbe(cold.system, journey.repository, brokerIP);
  const retained = await journey.sendScript(
    ["set -eu", skipperRetainedCheckoutHead(journey.repository), deniedGit].join("\n"),
    "cold-successor-retained-checkout-and-git-denial",
    successorPods,
  );
  assert.deepEqual(
    retained.commitShas,
    [journey.checkoutHead],
    "the successor must mount the same checkout",
  );
  const activeSuccessor = record(await api("GET", agentPath));
  assert.equal(activeSuccessor.activeRevisionId, successorId);
  assert.equal(activeSuccessor.desiredRuntimeState, "running");
  assert.deepEqual(
    await cold.brokerIngress(),
    [],
    "no runtime peer registered for the Git-free successor",
  );
  await baseline();
  await checkpoint(skipperColdRecoveryProof[3], {
    agentId: agent.id,
    revisionId: successorId,
    gatewayUID: successorPods.gateway.metadata.uid,
    harnessUID: successorPods.harness.metadata.uid,
    storage: storageBefore,
    checkoutHead: journey.checkoutHead,
    sameConversationRecalled: true,
  });
}

async function restartWorker(cold: Journey["coldRecovery"], waitFor: Journey["waitFor"]) {
  const selected = record(await cold.resource("deployment", workerDeployment, "-n", cold.system));
  const labels = record(record(record(selected.spec).selector).matchLabels);
  const deploymentMetadata = record(selected.metadata);
  assert.equal(deploymentMetadata.name, workerDeployment);
  assert.equal(record(selected.spec).replicas, 1);
  assert.equal(labels["app.kubernetes.io/component"], "worker");
  const selector = Object.entries(labels)
    .map(([key, value]) => key + "=" + readString(value))
    .join(",");
  const list = record(await cold.resource("pods", "-n", cold.system, "-l", selector));
  const candidates = entries(list.items).map(pod);
  assert.equal(candidates.length, 1);
  const worker = candidates[0]!;
  assert.ok(ready(worker));
  assert.equal(worker.metadata.namespace, cold.system);
  const workerParent = controller(worker.metadata, "ReplicaSet");
  const parent = record(await cold.resource("replicaset", workerParent.name, "-n", cold.system));
  assert.equal(record(parent.metadata).uid, workerParent.uid);
  assert.deepEqual(controller(parent.metadata, "Deployment"), {
    name: workerDeployment,
    uid: deploymentMetadata.uid,
  });
  const status = (
    entry: Pod,
    name: string,
    kind: "initContainerStatuses" | "containerStatuses",
  ) => {
    const selected = entries(entry.status[kind]).find((entry) => entry.name === name);
    assert.ok(selected);
    assert.equal(typeof selected.restartCount, "number");
    return {
      ready: selected.ready === true,
      containerID: selected.containerID,
      restartCount: Number(selected.restartCount),
    };
  };
  const before = status(worker, "worker", "initContainerStatuses");
  const broker = status(worker, "repository-credentials", "containerStatuses");
  assert.ok(before.ready && broker.ready);
  assert.equal(
    entries(worker.spec.initContainers).find((entry) => entry.name === "worker")?.restartPolicy,
    "Always",
  );
  assert.ok(typeof before.containerID === "string" && typeof broker.containerID === "string");
  await cold.assertCluster();
  const current = pod(await cold.resource("pod", worker.metadata.name, "-n", cold.system));
  assert.equal(current.metadata.uid, worker.metadata.uid);
  assert.equal(status(current, "worker", "initContainerStatuses").containerID, before.containerID);

  // Same installed PID-1 SIGTERM mechanism as worker-termination-installed.ts.
  await cold.mutateKubectl(
    "--request-timeout=20s",
    "exec",
    worker.metadata.name,
    "-n",
    cold.system,
    "-c",
    "worker",
    "--",
    "node",
    "-e",
    "process.kill(1, 'SIGTERM')",
  );
  return waitFor("Worker container did not restart in the same Pod", async () => {
    const current = pod(await cold.resource("pod", worker.metadata.name, "-n", cold.system));
    assert.equal(current.metadata.uid, worker.metadata.uid);
    assert.equal(
      status(current, "repository-credentials", "containerStatuses").containerID,
      broker.containerID,
    );
    const after = status(current, "worker", "initContainerStatuses");
    assert.ok(after.restartCount <= before.restartCount + 1, "unexpected repeated Worker restart");
    if (after.restartCount === before.restartCount + 1 && after.ready && ready(current)) {
      assert.ok(typeof after.containerID === "string");
      assert.notEqual(after.containerID, before.containerID);
      return { workerPodUID: current.metadata.uid, workerRestartCount: after.restartCount };
    }
    return undefined;
  });
}
