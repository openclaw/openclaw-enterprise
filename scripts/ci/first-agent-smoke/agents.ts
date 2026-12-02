import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { defaultAgentModel } from "../../../apps/controller/src/console/agents/starter-model.mts";
import type { AgentAuditPage } from "../../../packages/contracts/src/index.ts";
import { createHarnessConfiguration } from "../../../tests/helpers/harness-configuration.ts";
import { mountsGatewayRevision } from "../../first-agent-model.ts";
import {
  channelProxyDeploymentStep,
  isChannelProxyDeployment,
  log,
  minute,
  observeAgentStop,
  occ,
  root,
  run,
  waitFor,
  type AgentStopState,
  type ChannelProxyDeployment,
  type ChannelProxyDeploymentTiming,
  type RunOptions,
} from "./process.ts";
import {
  checkHttpChatDelivery,
  expectNoRuntimeAuditGrant,
  kubectl,
  MalformedSuccessfulApiReplyError,
  modelEvents,
  podList,
  runtimeAuditRowCount,
  runtimeAuditIds,
  signInConsole,
  wireField,
  withRefusedToolAdmission,
  withRefusedTurnWrite,
  withRefusedAgentRuntimeWrites,
  withRejectedAuditCredential,
  type KubernetesAccess,
  type LocalSetup,
  type SmokeStack,
  type Pod,
  type SmokeAgent,
} from "./setup.ts";

async function assertModelAnswered(nonce: string, label: string, responseNumber = 1) {
  const events = await modelEvents();
  const requests = events.filter(
    ({ event, text, caller }) => event === "request" && text === nonce && caller === label,
  );
  assert.ok(
    requests.length >= responseNumber,
    `${label}: the provider missed request ${responseNumber} for ${nonce}`,
  );
  const answers = events.filter(
    ({ event, status, text, caller }) =>
      event === "turn-answered" && status === 200 && text === nonce && caller === label,
  );
  const answered = answers[responseNumber - 1];
  assert.ok(
    answered,
    `${label}: the stand-in provider never answered ${nonce} with this Agent's credential`,
  );
  return answered.transport;
}

export function cli(
  stack: LocalSetup & Pick<Partial<SmokeStack>, "namespaceId">,
  args: readonly string[],
  options: RunOptions = {},
) {
  return run(occ, args, {
    env: {
      ...process.env,
      OCC_URL: stack.origin,
      OCC_SERVICE_KEY_FILE: stack.keyPath,
      OCC_NAMESPACE: stack.namespaceId,
    },
    timeout: 2 * minute,
    ...options,
  });
}

async function cliJson(stack: SmokeStack, args: string[], signal?: AbortSignal): Promise<unknown> {
  const result: unknown = JSON.parse(
    (await cli(stack, [...args, "-o", "json"], { signal })).stdout,
  );
  return result;
}

// Record the first paired poll that sees each signal. A previous attempt's
// code does not describe how the Worker spent the elapsed time.
function deploymentWaitObserver(
  context: ChannelProxyDeployment | undefined,
  now = () => performance.now(),
) {
  if (!isChannelProxyDeployment(context)) {
    return;
  }
  const started = now();
  const seen = new Set<string>();
  const first = (signal: string, elapsed: number) => {
    if (seen.has(signal)) {
      return;
    }
    seen.add(signal);
    log(`${context} wait observed ${signal} elapsedMs=${elapsed}`);
  };
  return (deployment: unknown, active: boolean, succeeded: boolean) => {
    try {
      const elapsed = Math.round(now() - started);
      if (active) {
        first("active-revision", elapsed);
      }
      if (succeeded) {
        first("deployment-succeeded", elapsed);
      }
      const progress = wireField(deployment, "progress");
      const attempt = progress == null ? undefined : wireField(progress, "lastAttempt");
      const code = attempt == null ? undefined : wireField(attempt, "code");
      switch (code) {
        case "PREDECESSOR_STOP_YIELDED":
        case "REVISION_INCOMPLETE":
        case "WORKSPACE_NODE_PENDING":
        case "WORKSPACE_NODE_BINDING_PENDING":
          first(code, elapsed);
      }
      if (code === "PREDECESSOR_STOP_YIELDED" && wireField(deployment, "status") === "running") {
        // The field describes the work row at this poll.
        const nextAttemptAt = wireField(progress, "nextAttemptAt");
        if (typeof nextAttemptAt === "string") {
          first("predecessor-stop-retry-queued", elapsed);
        } else if (nextAttemptAt === null) {
          first("predecessor-stop-retry-claimed", elapsed);
        }
      }
    } catch {
      // A diagnostic failure must not change the outcome of the poll.
    }
  };
}

// A deployment must settle at succeeded with its revision active; a failed
// status fails the smoke at once. Serving is proven separately by a model turn.
export async function waitForDeployment(
  stack: Pick<SmokeStack, "namespaceId" | "api">,
  agentId: string,
  revisionId: string | undefined,
  label: string,
  options: Parameters<typeof waitFor>[3] & {
    context?: ChannelProxyDeployment;
    signal?: AbortSignal;
  } = {},
) {
  const signal = options.signal;
  const observe = deploymentWaitObserver(options.context, options.now);
  const base = `/namespaces/${stack.namespaceId}/agents/${agentId}`;
  // A controller rollout can close either polling socket before fetch receives headers.
  // Share one retry across both GETs and all polls. Never replay the sibling read or a write.
  let retryAvailable = true;
  const read = (path: string, hasTime: () => boolean) =>
    stack.api("GET", path, undefined, { signal }).catch((error: unknown) => {
      const eligible = retryAvailable;
      retryAvailable = false;
      const fetchError = error instanceof Error ? error.cause : undefined;
      const socket = fetchError instanceof TypeError ? fetchError.cause : undefined;
      if (
        !eligible ||
        signal?.aborted ||
        !(socket instanceof Error) ||
        !("code" in socket) ||
        socket.code !== "UND_ERR_SOCKET" ||
        !hasTime()
      ) {
        throw error;
      }
      const retry = stack.api("GET", path, undefined, { signal });
      try {
        log(
          `deployment wait retrying ${path === base ? "Agent" : "deployment"} GET after UND_ERR_SOCKET`,
        );
      } catch {
        // Reporting must not change the result of the read already in flight.
      }
      return retry;
    });
  await waitFor(
    `${label} revision ${revisionId}`,
    async (hasTime) => {
      const deploymentRead = read(`${base}/deployments/${revisionId}`, hasTime);
      const terminalCheck = deploymentRead.then((deployment) => {
        if (deployment != null && wireField(deployment, "status") === "failed") {
          retryAvailable = false;
          throw new Error(
            `${label}: deployment failed ${JSON.stringify(wireField(deployment, "error"))}`,
          );
        }
      });
      let agentRead: Promise<unknown>;
      try {
        agentRead = read(base, hasTime);
      } catch (error) {
        retryAvailable = false;
        // Join both reads while preserving the settlement order of returned promises.
        agentRead = Promise.reject(error);
      }
      // Keep both reads at the same depth so the first rejection wins.
      const [deployment, agent] = await Promise.all([deploymentRead, agentRead, terminalCheck]);
      const status = wireField(deployment, "status");
      const active = wireField(agent, "activeRevisionId");
      const succeeded = status === "succeeded";
      observe?.(deployment, revisionId !== undefined && active === revisionId, succeeded);
      return {
        done: succeeded && active === revisionId,
        state: { deployment: status, active },
      };
    },
    10 * minute,
    options,
  ).finally(() => {
    // A losing read may settle after the wait has already failed.
    retryAvailable = false;
  });
}

// Pending or Running Agent Pods. A terminating Pod (deletionTimestamp set)
// can still be running during graceful shutdown, so it counts unless the
// caller asks for live Pods only (gateway selection).
export async function agentPods(
  stack: KubernetesAccess,
  agentId: string,
  { includeTerminating = false } = {},
): Promise<Pod[]> {
  const { stdout } = await kubectl(stack, [
    "get",
    "pods",
    "--all-namespaces",
    "-l",
    `openclaw.dev/agent=${agentId}`,
    "-o",
    "json",
  ]);
  // Completed setup Pods are history, not workloads.
  return podList(stdout).filter((pod) => {
    if (!includeTerminating && pod.metadata.deletionTimestamp) {
      return false;
    }
    const phase = pod.status?.phase;
    return phase === "Pending" || phase === "Running";
  });
}

export function idHash(id: string) {
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}

export interface GatewayPod {
  namespace: string;
  pod: string;
}

async function readyGatewayPods(
  stack: KubernetesAccess,
  agentId: string,
  revisionId: string,
): Promise<Pod[]> {
  const pods = await agentPods(stack, agentId);
  return pods.filter(
    (pod) =>
      pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
      mountsGatewayRevision(pod, agentId, revisionId) &&
      pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True"),
  );
}

interface SubmittedAgentRevision {
  readonly id: string;
  readonly createdAt: unknown;
}

type GatewayTimingContext = ChannelProxyDeployment | "reader-successor" | "codex-after-stop";

function revisionTimestamp(value: unknown): number | undefined {
  // Local Setup serializes PostgreSQL revision times as UTC ISO strings with milliseconds.
  if (typeof value !== "string" || value.length !== 24) {
    return undefined;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : undefined;
}

function kubernetesTimestamp(value: unknown): number | undefined {
  // Kubernetes resource timestamps here use UTC with whole-second resolution.
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value)) {
    return undefined;
  }
  const parsed = Date.parse(value);
  // Date.parse can normalize invalid calendar dates.
  if (Number.isFinite(parsed) && new Date(parsed).toISOString() === `${value.slice(0, -1)}.000Z`) {
    return parsed;
  }
  return undefined;
}

function podConditionTimestamp(pod: Pod, type: "PodScheduled" | "Ready") {
  const matches = pod.status?.conditions?.filter((condition) => condition?.type === type);
  const condition = matches?.length === 1 ? matches[0] : undefined;
  return condition?.status === "True"
    ? kubernetesTimestamp(condition.lastTransitionTime)
    : undefined;
}

function podInterval(start: number | undefined, end: number | undefined): number | undefined {
  if (start === undefined || end === undefined) {
    return undefined;
  }
  const elapsed = end - start;
  return elapsed >= 0 && elapsed <= 60 * minute ? elapsed : undefined;
}

function logPodTiming(
  context: GatewayTimingContext,
  message: string,
  intervals: readonly [name: string, elapsed: number | undefined][],
) {
  const fields = intervals.flatMap(([name, elapsed]) =>
    elapsed === undefined ? [] : [`${name}=${elapsed}`],
  );
  if (fields.length > 0) {
    log(`${context}: ${message} ${fields.join(" ")}`);
  }
}

function logGatewayPodIntervals(pod: Pod, context: GatewayTimingContext) {
  const created = kubernetesTimestamp(pod.metadata.creationTimestamp);
  const scheduled = podConditionTimestamp(pod, "PodScheduled");
  const containerStatuses = pod.status?.containerStatuses;
  const gateways = Array.isArray(containerStatuses)
    ? containerStatuses.filter((container) => container?.name === "gateway")
    : [];
  const gateway = gateways.length === 1 ? gateways[0] : undefined;
  const started =
    gateway?.restartCount === 0 &&
    gateway.lastState?.terminated == null &&
    gateway.state?.waiting == null &&
    gateway.state?.terminated == null
      ? kubernetesTimestamp(gateway.state?.running?.startedAt)
      : undefined;
  const ready = gateway?.ready === true ? podConditionTimestamp(pod, "Ready") : undefined;

  // Ready is the latest recorded transition in this sample. These intervals do
  // not measure the deployment's wall time or the old Pod's retirement.
  logPodTiming(context, "sampled gateway Pod intervals", [
    ["createdToScheduledMs", podInterval(created, scheduled)],
    ["scheduledToGatewayStartMs", podInterval(scheduled, started)],
    ["gatewayStartToLatestPodReadyMs", podInterval(started, ready)],
  ]);
}

function logHarnessPodOffsets(
  pods: Pod[],
  agentId: string,
  revisionId: string,
  revisionCreated: number | undefined,
  context: GatewayTimingContext,
) {
  const harnesses = pods.filter(
    ({ metadata: { labels } }) =>
      labels?.["openclaw.dev/workload-role"] === "agent" &&
      labels["openclaw.dev/agent"] === agentId &&
      labels["openclaw.dev/revision"] === revisionId,
  );
  const harness = harnesses.length === 1 ? harnesses[0] : undefined;
  if (harness === undefined) {
    return;
  }
  const created = kubernetesTimestamp(harness.metadata.creationTimestamp);
  const ready = Array.isArray(harness.status?.conditions)
    ? podConditionTimestamp(harness, "Ready")
    : undefined;
  logPodTiming(context, "sampled harness Pod offsets", [
    ["revisionToHarnessPodCreationMs", podInterval(revisionCreated, created)],
    [
      "revisionToHarnessPodLatestReadyMs",
      created !== undefined && ready !== undefined && ready >= created
        ? podInterval(revisionCreated, ready)
        : undefined,
    ],
  ]);
  return harness;
}

const dnsLabel = /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/u;

// Never interpret Pod-supplied identifiers as flags or paths.
function validTimingTarget(namespace: string, name: string) {
  return (
    typeof namespace === "string" &&
    namespace.length <= 63 &&
    dnsLabel.test(namespace) &&
    typeof name === "string" &&
    name.length <= 253 &&
    name.split(".").every((part) => dnsLabel.test(part))
  );
}

const controllerFields =
  'jsonpath={.apiVersion}{"\\t"}{.kind}{"\\t"}{.metadata.name}{"\\t"}{.metadata.namespace}{"\\t"}{.metadata.uid}{"\\t"}{.metadata.creationTimestamp}{"\\t"}{.metadata.deletionTimestamp}';
const replicaSetOwnerFields = controllerFields + '{"\\t"}{.metadata.ownerReferences}';

const gatewayTimingBudgetMs = 2_000;

interface GatewayTimingSample {
  stack: KubernetesAccess;
  namespace: string;
  deadline: number;
}

async function gatewayTimingFields(
  sample: GatewayTimingSample,
  resource: "configmap" | "replicasets.v1.apps" | "deployments.v1.apps" | "pod",
  name: string,
  projection: string,
): Promise<string[] | undefined> {
  const { namespace, deadline } = sample;
  if (!validTimingTarget(namespace, name) || performance.now() >= deadline) {
    return undefined;
  }
  const stdout = await gatewayTimingOutput(
    sample,
    ["get", resource, name, "-n", namespace, "-o", projection],
    resource === "configmap" ? 256 : 512,
  );
  return stdout?.split("\t");
}

async function gatewayTimingOutput(
  sample: GatewayTimingSample,
  args: string[],
  maxBytes: number,
): Promise<string | undefined> {
  const { deadline } = sample;
  if (performance.now() >= deadline) {
    return undefined;
  }
  return new Promise<string | undefined>((resolve) => {
    const child = spawn(
      "kubectl",
      ["--kubeconfig", sample.stack.kubeconfig, "--context", sample.stack.context, ...args],
      { cwd: root, stdio: ["ignore", "pipe", "ignore"] },
    );
    // Bound stdout and discard stderr at spawn.
    const output = Buffer.alloc(maxBytes);
    let length = 0;
    let stopped = false;
    const stop = () => {
      if (!stopped) {
        stopped = true;
        child.kill("SIGKILL");
        child.stdout.destroy();
      }
    };
    const remaining = Math.min(gatewayTimingBudgetMs, deadline - performance.now());
    const timer = remaining > 0 ? setTimeout(stop, remaining) : undefined;
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) {
        return;
      }
      if (length + chunk.length > output.length) {
        stop();
        return;
      }
      chunk.copy(output, length);
      length += chunk.length;
    });
    child.stdout.once("error", stop);
    child.once("error", () => {
      stopped = true;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(
        code === 0 && !stopped && performance.now() < deadline
          ? output.toString("utf8", 0, length)
          : undefined,
      );
    });
    if (timer === undefined) {
      stop();
    }
  }).catch(() => undefined);
}

async function gatewayConfigMapCreatedAt(
  sample: GatewayTimingSample,
  configMap: string,
  agentId: string,
): Promise<number | undefined> {
  const fields = await gatewayTimingFields(
    sample,
    "configmap",
    configMap,
    'jsonpath={.metadata.name}{"\\t"}{.metadata.namespace}{"\\t"}{.metadata.labels.openclaw\\.dev/agent}{"\\t"}{.immutable}{"\\t"}{.metadata.creationTimestamp}{"\\t"}{.metadata.deletionTimestamp}',
  );
  if (fields === undefined) {
    return undefined;
  }
  const [name, observedNamespace, owner, immutable, createdAt, deletionTimestamp, extra] = fields;
  if (
    name === configMap &&
    observedNamespace === sample.namespace &&
    owner === agentId &&
    immutable === "true" &&
    deletionTimestamp === "" &&
    extra === undefined
  ) {
    return kubernetesTimestamp(createdAt);
  }
  return undefined;
}

interface GatewayController {
  kind: "ReplicaSet" | "Deployment";
  name: string;
  uid: string;
}

function controllingOwner(ownerReferences: unknown, kind: GatewayController["kind"]) {
  if (!Array.isArray(ownerReferences) || ownerReferences.length > 64) {
    return undefined;
  }
  let owner: GatewayController | undefined;
  for (const ref of ownerReferences as unknown[]) {
    if (ref == null || typeof ref !== "object" || Array.isArray(ref)) {
      return undefined;
    }
    const controller = wireField(ref, "controller");
    if (controller != null && typeof controller !== "boolean") {
      return undefined;
    }
    if (controller === true) {
      const name = wireField(ref, "name");
      const uid = wireField(ref, "uid");
      if (
        owner !== undefined ||
        wireField(ref, "apiVersion") !== "apps/v1" ||
        wireField(ref, "kind") !== kind ||
        typeof name !== "string" ||
        typeof uid !== "string" ||
        !/^[a-zA-Z0-9._-]{1,128}$/u.test(uid)
      ) {
        return undefined;
      }
      owner = { kind, name, uid };
    }
  }
  return owner;
}

async function gatewayControllerTiming(
  sample: GatewayTimingSample,
  owner: GatewayController | undefined,
  projection = controllerFields,
) {
  if (owner === undefined) {
    return undefined;
  }
  const fields = await gatewayTimingFields(
    sample,
    owner.kind === "ReplicaSet" ? "replicasets.v1.apps" : "deployments.v1.apps",
    owner.name,
    projection,
  );
  if (fields?.length !== (projection === replicaSetOwnerFields ? 8 : 7)) {
    return undefined;
  }
  const [apiVersion, observedKind, name, observedNamespace, uid, createdAt, deleted, owners] =
    fields;
  if (
    apiVersion !== "apps/v1" ||
    observedKind !== owner.kind ||
    name !== owner.name ||
    observedNamespace !== sample.namespace ||
    uid !== owner.uid ||
    deleted !== ""
  ) {
    return undefined;
  }
  return { created: kubernetesTimestamp(createdAt), owners };
}

// Report the slowest channel preparation in the sampled tail, with its own nested
// wait. A later, cheap reconciliation can be the last pass. Never print log text.
async function logChannelPreparation(
  sample: GatewayTimingSample,
  context: GatewayTimingContext,
  agentId: string,
  revisionId: string,
) {
  const ns = sample.stack.state.platformNamespace;
  if (typeof ns !== "string" || ns.length > 63 || !dnsLabel.test(ns)) {
    return;
  }
  // Ask for one extra byte so a truncated, oversized tail exceeds the local cap.
  const maxBytes = 64 * 1024;
  const output = await gatewayTimingOutput(
    sample,
    [
      "logs",
      "deployment/openclaw-enterprise-worker",
      "-n",
      ns,
      "-c",
      "worker",
      "--tail=64",
      `--limit-bytes=${maxBytes + 1}`,
    ],
    maxBytes,
  );
  if (!output) {
    return;
  }
  let slowest: { prepare: number; wait: number | undefined } | undefined;
  for (const line of output.split("\n").slice(0, -1)) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !record ||
      typeof record !== "object" ||
      wireField(record, "service") !== "occ-worker" ||
      wireField(record, "event") !== "worker.completed" ||
      wireField(record, "operation") !== "agent_revision.reconcile" ||
      wireField(record, "agentId") !== agentId ||
      wireField(record, "revisionId") !== revisionId ||
      wireField(record, "workId") !== `agent_revision:${revisionId}:reconcile`
    ) {
      continue;
    }
    const prepare = wireField(record, "channelPrepareMs");
    const wait = wireField(record, "channelWaitInstalledMs");
    if (
      typeof prepare !== "number" ||
      !Number.isSafeInteger(prepare) ||
      prepare < 0 ||
      prepare > 60 * minute
    ) {
      continue;
    }
    if (
      wait !== undefined &&
      (typeof wait !== "number" || !Number.isSafeInteger(wait) || wait < 0 || wait > prepare)
    ) {
      continue;
    }
    if (!slowest || prepare > slowest.prepare) {
      slowest = { prepare, wait };
    }
  }
  if (slowest && performance.now() < sample.deadline) {
    logPodTiming(context, "longest sampled Worker channel preparation", [
      ["channelPrepareMs", slowest.prepare],
      ["channelWaitInstalledMs", slowest.wait],
    ]);
  }
}

async function logNodeConnection(sample: GatewayTimingSample, pod: Pod, revisionCreated: number) {
  const { name, namespace, labels, deletionTimestamp } = pod.metadata;
  const uid = wireField(pod.metadata, "uid");
  const agents = pod.status?.containerStatuses?.filter((c) => c.name === "agent");
  const agent = agents?.length === 1 ? agents[0] : undefined;
  const container = agent && wireField(agent, "containerID");
  const startedAt = agent?.state?.running?.startedAt;
  const started = kubernetesTimestamp(startedAt);
  if (
    !validTimingTarget(namespace, name) ||
    deletionTimestamp != null ||
    !labels ||
    typeof uid !== "string" ||
    !uid ||
    typeof container !== "string" ||
    !container ||
    pod.status?.phase !== "Running" ||
    agent?.restartCount !== 0 ||
    agent.lastState?.terminated != null ||
    agent.state?.waiting != null ||
    agent.state?.terminated != null ||
    started === undefined ||
    // The kubelet drops milliseconds. Compare whole seconds here and check
    // the precise log timestamp against the revision below.
    started < Math.floor(revisionCreated / 1000) * 1000
  ) {
    return;
  }
  const maxBytes = 64 * 1024;
  const output = await gatewayTimingOutput(
    sample,
    [
      "logs",
      `pod/${name}`,
      "-n",
      namespace,
      "-c",
      "agent",
      "--timestamps",
      "--tail=64",
      `--limit-bytes=${maxBytes + 1}`,
    ],
    maxBytes,
  );
  if (!output) {
    return;
  }
  // A name can be reused, and the container can restart while kubectl reads its log.
  const current = await gatewayTimingFields(
    { ...sample, namespace },
    "pod",
    name,
    'jsonpath={.metadata.name}{"\\t"}{.metadata.namespace}{"\\t"}{.metadata.uid}{"\\t"}{.metadata.deletionTimestamp}{"\\t"}{.metadata.labels.openclaw\\.dev/agent}{"\\t"}{.metadata.labels.openclaw\\.dev/revision}{"\\t"}{.metadata.labels.openclaw\\.dev/workload-role}{"\\t"}{.status.phase}{range .status.containerStatuses[?(@.name=="agent")]}{"\\t"}{.containerID}{"\\t"}{.restartCount}{"\\t"}{.state.running.startedAt}{end}',
  );
  const expected = [
    name,
    namespace,
    uid,
    "",
    labels["openclaw.dev/agent"],
    labels["openclaw.dev/revision"],
    "agent",
    "Running",
    container,
    "0",
    startedAt,
  ];
  if (
    !current ||
    current.length !== expected.length ||
    !current.every((value, i) => value === expected[i])
  ) {
    return;
  }
  const timing = nodeConnectionIntervals(output, started, revisionCreated);
  if (!timing || performance.now() >= sample.deadline) {
    return;
  }
  logPodTiming("channel-proxy-move-deploy-a", "sampled file node connection", [
    ["revisionToEarliestSampledHelloMs", timing.helloMs],
    ["lastSampled503ToHelloMs", timing.since503Ms],
  ]);
}

function nodeConnectionIntervals(output: string, started: number, revisionCreated: number) {
  // Nanosecond offsets within the one-hour sample fit exactly in a JS number.
  let hello: number | undefined;
  const refusals: number[] = [];
  for (const line of output.split("\n").slice(0, -1)) {
    const match =
      /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z node host gateway (connected: |connect failed: gateway rejected websocket upgrade \(HTTP 503\)(?::|$))/u.exec(
        line,
      );
    if (!match) {
      continue;
    }
    const second = kubernetesTimestamp(`${match[1]}Z`);
    if (second === undefined || second < started) {
      continue;
    }
    const ns = (second - revisionCreated) * 1_000_000 + Number((match[2] ?? "").padEnd(9, "0"));
    if (podInterval(0, ns / 1_000_000) === undefined) {
      continue;
    }
    if (match[3] === "connected: ") {
      hello = Math.min(hello ?? ns, ns);
    } else {
      refusals.push(ns);
    }
  }
  if (hello === undefined) {
    return;
  }
  let last503: number | undefined;
  for (const ns of refusals) {
    if (ns < hello) {
      last503 = Math.max(last503 ?? ns, ns);
    }
  }
  return {
    helloMs: Math.floor(hello / 1_000_000),
    since503Ms: last503 === undefined ? undefined : Math.floor((hello - last503) / 1_000_000),
  };
}

async function logGatewayDeploymentOffsets(
  sample: GatewayTimingSample,
  context: GatewayTimingContext,
  snapshotCreated: number | undefined,
  replicaSet: GatewayController | undefined,
  replicaSetCreated: number | undefined,
  agentId: string,
  revisionId: string,
) {
  // Check the same ReplicaSet again before following its owner. Its original
  // timing has already been logged and does not depend on this optional read.
  const current = await gatewayControllerTiming(sample, replicaSet, replicaSetOwnerFields);
  if (!current?.owners || current.created !== replicaSetCreated) {
    return;
  }
  const owner = controllingOwner(JSON.parse(current.owners), "Deployment");
  const deployment = await gatewayControllerTiming(sample, owner);
  const before = podInterval(snapshotCreated, deployment?.created);
  const after = podInterval(deployment?.created, replicaSetCreated);
  if (before !== undefined && after !== undefined) {
    logPodTiming(context, "sampled gateway Deployment offsets", [
      ["gatewayConfigMapToDeploymentCreationMs", before],
      ["gatewayDeploymentToReplicaSetCreationMs", after],
    ]);
    if (context === "channel-proxy-move-deploy-a") {
      await logChannelPreparation(sample, context, agentId, revisionId);
    }
  }
}

export async function readyGateway(
  stack: KubernetesAccess,
  agentId: string,
  revision: string | SubmittedAgentRevision,
  context?: GatewayTimingContext,
): Promise<GatewayPod> {
  const revisionId = typeof revision === "string" ? revision : revision.id;
  const pods = await agentPods(stack, agentId);
  // Match the revision's ConfigMap in a direct or projected Gateway volume.
  const gateways = pods.filter(
    (pod) =>
      pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway" &&
      mountsGatewayRevision(pod, agentId, revisionId) &&
      pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True"),
  );
  assert.equal(
    gateways.length,
    1,
    `expected one Ready gateway Pod for ${revisionId}, found ${gateways.length} of ${pods.length} Agent Pods`,
  );
  const gateway = gateways[0]!;
  const { namespace, name } = gateway.metadata;
  if (
    (context === "reader-successor" ||
      context === "codex-after-stop" ||
      isChannelProxyDeployment(context)) &&
    gateway.metadata.labels?.["openclaw.dev/agent"] === agentId
  ) {
    try {
      logGatewayPodIntervals(gateway, context);
    } catch {
      // Optional timing data must never change gateway selection or its outcome.
    }
    if (typeof revision !== "string") {
      try {
        // PostgreSQL and the Kubernetes API server can disagree about wall time.
        // Pod creation is recorded to whole seconds and may be for a replacement.
        const revisionCreated = revisionTimestamp(revision.createdAt);
        const podCreated = kubernetesTimestamp(gateway.metadata.creationTimestamp);
        const elapsed = podInterval(revisionCreated, podCreated);
        if (elapsed !== undefined) {
          log(`${context}: revisionToPodCreationMs=${elapsed}`);
        }
        const harness = logHarnessPodOffsets(pods, agentId, revisionId, revisionCreated, context);
        // The snapshot has an Agent label and a revision-derived name. The
        // revision label on the selected Pod also binds its mount to this deployment.
        const matchesRevision =
          namespace && gateway.metadata.labels["openclaw.dev/revision"] === revisionId;
        // All optional reads, including follow-ups, share one monotonic deadline.
        const sample = { stack, namespace, deadline: performance.now() + gatewayTimingBudgetMs };
        if (elapsed !== undefined && matchesRevision) {
          const replicaSetOwner =
            gateway.metadata.deletionTimestamp == null
              ? controllingOwner(gateway.metadata.ownerReferences, "ReplicaSet")
              : undefined;
          const [snapshotCreated, replicaSet] = await Promise.all([
            gatewayConfigMapCreatedAt(
              sample,
              `gateway-${idHash(agentId)}-rev-${idHash(revisionId)}`,
              agentId,
            ),
            gatewayControllerTiming(sample, replicaSetOwner),
          ]);
          const beforeSnapshot = podInterval(revisionCreated, snapshotCreated);
          const afterSnapshot = podInterval(snapshotCreated, podCreated);
          if (beforeSnapshot !== undefined && afterSnapshot !== undefined) {
            logPodTiming(context, "sampled gateway configuration snapshot offsets", [
              ["revisionToGatewayConfigMapCreationMs", beforeSnapshot],
              ["gatewayConfigMapToPodCreationMs", afterSnapshot],
            ]);
            const beforeReplicaSet = podInterval(snapshotCreated, replicaSet?.created);
            const afterReplicaSet = podInterval(replicaSet?.created, podCreated);
            if (beforeReplicaSet !== undefined && afterReplicaSet !== undefined) {
              logPodTiming(context, "sampled gateway ReplicaSet offsets", [
                ["gatewayConfigMapToReplicaSetCreationMs", beforeReplicaSet],
                ["gatewayReplicaSetToPodCreationMs", afterReplicaSet],
              ]);
              await logGatewayDeploymentOffsets(
                sample,
                context,
                snapshotCreated,
                replicaSetOwner,
                replicaSet?.created,
                agentId,
                revisionId,
              );
            }
          }
        }
        if (
          context === "channel-proxy-move-deploy-a" &&
          matchesRevision &&
          harness &&
          revisionCreated !== undefined
        ) {
          await logNodeConnection(sample, harness, revisionCreated);
        }
      } catch {
        // An unavailable sample must not change the readiness result.
      }
    }
  }
  return { namespace, pod: name };
}

// Runs inside the gateway container: one authenticated OpenAI-compatible chat
// turn through the Agent's own gateway, as a client of the Agent would send it.
const gatewayTurn = `async function gatewayTurn({ prompt }) {
  const port = process.env.OPENCLAW_GATEWAY_PORT ?? "8080";
  try {
    const response = await fetch(\`http://127.0.0.1:\${port}/v1/chat/completions\`, {
      method: "POST",
      headers: {
        authorization: \`Bearer \${process.env.OPENCLAW_GATEWAY_PASSWORD}\`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "openclaw/default",
        stream: false,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(170_000),
    });
    const payload = await response.json().catch(() => undefined);
    const message = response.status === 200 ? payload?.choices?.[0]?.message : undefined;
    process.stdout.write(
      JSON.stringify({
        status: response.status,
        role: message?.role === "assistant" ? "assistant" : undefined,
        content: typeof message?.content === "string" ? message.content : undefined,
        invalidResponse: payload === undefined,
      }),
    );
  } catch {
    process.stdout.write("{}");
  }
}`;

export function assertChatReply(result: unknown, nonce: string, label: string) {
  assert.ok(
    wireField(result, "status") !== undefined,
    `${label}: chat request failed before an HTTP response`,
  );
  assert.equal(wireField(result, "status"), 200, `${label}: chat turn failed`);
  assert.ok(
    !wireField(result, "invalidResponse"),
    `${label}: chat turn returned an unreadable response`,
  );
  assertAssistantReply(result, nonce, label);
}

function assertAssistantReply(result: unknown, nonce: string, label: string) {
  assert.ok(
    wireField(result, "role") === "assistant",
    `${label}: reply was not an assistant message`,
  );
  // The assistant must return the nonce to prove it answered this request.
  const content = wireField(result, "content");
  assert.ok(
    typeof content === "string" && content.trim() === nonce,
    `${label}: assistant reply did not equal the nonce`,
  );
}

export async function gatewayChat(
  stack: LocalSetup,
  { namespace, pod }: GatewayPod,
  prompt: string,
): Promise<unknown> {
  const script = `await (${gatewayTurn})(${JSON.stringify({ prompt })});`;
  const { stdout } = await kubectl(
    stack,
    ["exec", "-i", "-n", namespace, pod, "-c", "gateway", "--", "node", "--input-type=module", "-"],
    { input: script, timeout: 4 * minute },
  );
  const result: unknown = JSON.parse(stdout);
  return result;
}

export async function chatTurn(
  stack: SmokeStack,
  agent: SmokeAgent,
  revision: string | SubmittedAgentRevision,
  context?: "codex-after-stop",
) {
  const gateway = await readyGateway(stack, agent.id, revision, context);
  const nonce = `OCE_SMOKE_${randomUUID()}`;
  const prompt = `Reply with exactly this nonce and no other text: ${nonce}`;
  const result = await gatewayChat(stack, gateway, prompt);
  assertChatReply(result, nonce, agent.label);
  const transport = await assertModelAnswered(nonce, agent.label);
  const revisionId = typeof revision === "string" ? revision : revision.id;
  log(`${agent.label}: chat turn on ${revisionId} answered over ${transport}`);
  return nonce;
}

export async function allowAgentAuditRead(
  stack: Pick<LocalSetup, "directory" | "state"> & { namespaceId: string },
  agent: Pick<SmokeAgent, "id">,
  adminPassword: string,
) {
  const administrator = await signInConsole(stack, {
    email: "admin@development.openclaw.invalid",
    password: adminPassword,
  });
  const reader = {
    email: `smoke-audit-${randomUUID()}@development.openclaw.invalid`,
    password: randomUUID(),
  };
  // Provision the reader without an initial role. The response identifies its IAM Principal.
  const account = await administrator("POST", "/api/auth/accounts", reader);
  const principalId = wireField(account, "principalId");
  assert.ok(
    typeof principalId === "string" && principalId.startsWith("prn_"),
    "missing Principal ID",
  );
  const base = `/namespaces/${stack.namespaceId}`;
  const api = await signInConsole(stack, reader);
  const path = `${base}/agents/${agent.id}/audit-events`;
  const readAudit = async (signal?: AbortSignal) =>
    (await api("GET", `${path}?limit=100`, undefined, { signal })) as AgentAuditPage;
  async function readAllAudit(signal?: AbortSignal) {
    const events: AgentAuditPage["events"] = [];
    let cursor: string | null = null;
    do {
      const query = cursor === null ? "limit=100" : `cursor=${encodeURIComponent(cursor)}`;
      const page = (await api("GET", `${path}?${query}`, undefined, { signal })) as AgentAuditPage;
      events.push(...page.events);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return events;
  }
  const readMessage = (id: string) => api("GET", `${path}/${id}/message`);
  // The same human session gains access only after the direct Agent grant.
  await assert.rejects(readAudit(), /HTTP 403$/);
  async function grant(action: "read_audit" | "read_audit_content") {
    const role = await administrator("POST", `${base}/iam/roles`, {
      name: `First Agent ${action}`,
      permissions: [{ action, resourceKind: "agent" }],
    });
    await administrator("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: principalId,
      roleId: wireField(role, "id"),
      resourceKind: "agent",
      resourceId: agent.id,
    });
  }
  await grant("read_audit");
  return { readAudit, readAllAudit, readMessage, grantContent: () => grant("read_audit_content") };
}

type AuditReader = Awaited<ReturnType<typeof allowAgentAuditRead>>;
type SmokeRuntime = "codex" | "embedded-openclaw" | "dedicated-openclaw";

async function assertHttpChatAudit(
  reader: AuditReader,
  input: {
    requestId: string;
    turnId: string;
    revisionId: string;
    messageCount: number;
    text: string;
  },
) {
  const events = await waitFor(
    `HTTP chat audit for request ${input.requestId}`,
    async () => {
      const page = await reader.readAudit();
      const records = page.events
        .filter((event) => event.event === "http_chat")
        .filter((event) => event.requestId === input.requestId);
      const admitted = records.find((event) => event.action === "openclaw.agents.chat.admitted");
      const completed = records.find((event) => event.action === "openclaw.agents.chat.completed");
      return {
        done: !!admitted && completed?.turnId === input.turnId,
        value: { admitted, completed },
      };
    },
    minute,
  );
  assert.ok(events?.admitted && events.completed);
  for (const event of [events.admitted, events.completed]) {
    assert.equal(event.agentRevisionId, input.revisionId);
    assert.equal(event.messageCount, input.messageCount);
    assert.ok(!JSON.stringify(event).includes(input.text), "HTTP audit exposed message content");
  }
  assert.equal(events.admitted.turnId, undefined, "admission invented a turn before the reply");
  const completionIdHash = createHash("sha256")
    .update(`audit-chat-completion-v1:${input.turnId}`)
    .digest("hex");
  assert.equal(
    events.completed.completionIdHash,
    completionIdHash,
    "HTTP result lost its completion hash",
  );
  assert.equal(events.completed.turnId, input.turnId, "HTTP result linked the wrong turn");
}

export async function assertAgentTurnAudit(
  readAudit: () => Promise<AgentAuditPage>,
  {
    label,
    revisionId,
    runtimeSource,
    sessionId,
    turnId,
    startId,
    model,
    responseIdHash,
    previousIds,
    requireSuccess = true,
  }: {
    label: string;
    revisionId: string;
    runtimeSource: "openclaw" | "codex";
    sessionId?: string;
    turnId?: string;
    startId?: string;
    model?: string;
    responseIdHash?: string;
    previousIds?: ReadonlySet<string>;
    requireSuccess?: boolean;
  },
) {
  const event = await waitFor(
    `${label} turn audit on ${revisionId}`,
    async () => {
      const page = await readAudit();
      const events = page.events
        .filter((event) => event.event === "runtime_activity")
        .filter(
          (event) =>
            event.details.runtimeSource === runtimeSource &&
            event.details.agentRevisionId === revisionId &&
            !previousIds?.has(event.id) &&
            (sessionId === undefined ||
              ("sessionId" in event.details && event.details.sessionId === sessionId)),
        );
      const starts = events.filter((event) => event.action === "openclaw.runtime.turn.started");
      const completes = events.filter(
        (event) => event.action === "openclaw.runtime.turn.completed",
      );
      const modelStarts = events.filter(
        (event) => event.action === "openclaw.runtime.model_call.started",
      );
      const modelResults = events.filter(
        (event) => event.action === "openclaw.runtime.model_call.completed",
      );
      const value = completes.find(({ details: turn }) => {
        const started = starts.some(
          ({ details }) => details.sessionId === turn.sessionId && details.turnId === turn.turnId,
        );
        if (
          !started ||
          (requireSuccess && turn.outcome !== "succeeded") ||
          (turnId !== undefined && turn.turnId !== turnId)
        ) {
          return false;
        }
        // Attempt delivery can lag the reply. Wait before rejecting the credential
        // or disabling audit so an earlier request cannot enter the next fault.
        if (
          runtimeSource === "codex" &&
          !events.some(
            (event) =>
              event.action === "openclaw.runtime.model_attempt.observed" &&
              event.details.sessionId === turn.sessionId &&
              event.details.turnId === turn.turnId,
          )
        ) {
          return false;
        }
        if (responseIdHash !== undefined) {
          return events.some(
            (event) =>
              event.action === "openclaw.runtime.model_response.observed" &&
              event.details.sessionId === turn.sessionId &&
              event.details.turnId === turn.turnId &&
              event.details.provider === "codex" &&
              event.details.model === model &&
              event.details.responseIdHash === responseIdHash,
          );
        }
        if (model === undefined) {
          return true;
        }
        return modelResults.some(({ details: result }) => {
          if (
            result.outcome !== "succeeded" ||
            result.model !== model ||
            result.sessionId !== turn.sessionId ||
            result.turnId !== turn.turnId
          ) {
            return false;
          }
          return modelStarts.some(
            ({ details: start }) =>
              start.modelCallId === result.modelCallId &&
              start.sessionId === result.sessionId &&
              start.turnId === result.turnId &&
              start.model === result.model &&
              start.provider === result.provider,
          );
        });
      });
      if (value) {
        const matching = starts.filter(
          ({ details }) =>
            details.sessionId === value.details.sessionId &&
            details.turnId === value.details.turnId,
        );
        assert.equal(matching.length, 1, `${label}: expected one start for the completed turn`);
        if (startId !== undefined) {
          assert.equal(matching[0]!.id, startId, `${label}: retry changed the event ID`);
        }
      }
      return {
        done: value !== undefined,
        value,
        state: { actions: events.map(({ action }) => action) },
      };
    },
    minute,
  );
  assert.ok(event);
  log(
    `${label}: stored matching turn start and result (${event.details.outcome}) on ${revisionId}`,
  );
  return event;
}

export async function assertAgentToolAudit(
  readAudit: () => Promise<AgentAuditPage>,
  {
    label,
    revisionId,
    runtimeSource,
    toolName,
    previousIds,
    expected,
    requireArgumentLink = false,
  }: {
    label: string;
    revisionId: string;
    runtimeSource: "openclaw" | "codex";
    toolName: string;
    previousIds: ReadonlySet<string>;
    expected: "admitted-success" | "admitted-failure" | "admission-refused";
    requireArgumentLink?: boolean;
  },
) {
  return await waitFor(
    `${label} ${toolName} audit on ${revisionId}`,
    async () => {
      const page = await readAudit();
      const events = page.events
        .filter((event) => event.event === "runtime_activity")
        .filter(
          (event) =>
            event.details.runtimeSource === runtimeSource &&
            event.details.agentRevisionId === revisionId &&
            !previousIds.has(event.id),
        );
      const requests = events.filter(
        (event) =>
          event.action === "openclaw.runtime.tool_call.requested" &&
          event.details.toolName === toolName,
      );
      const value = requests.find((request) => {
        if (request.action !== "openclaw.runtime.tool_call.requested") {
          return false;
        }
        const { sessionId, turnId, toolCallId } = request.details;
        const completedTurn = events.some(
          (event) =>
            event.action === "openclaw.runtime.turn.completed" &&
            event.details.sessionId === sessionId &&
            event.details.turnId === turnId &&
            event.details.outcome === "succeeded",
        );
        if (!completedTurn) {
          return false;
        }
        const admitted = events.find(
          (event) =>
            event.action === "openclaw.runtime.tool_attempt.admitted" &&
            event.details.observedBy === "gateway_hook" &&
            event.details.sessionId === sessionId &&
            event.details.turnId === turnId &&
            event.details.toolCallId === toolCallId &&
            event.details.toolName === toolName,
        );
        if (expected === "admission-refused") {
          return (
            admitted === undefined &&
            events.some(
              (event) =>
                event.action === "openclaw.runtime.policy.decided" &&
                event.details.policy === "gateway_tool_audit" &&
                event.details.decision === "deny" &&
                event.details.sessionId === sessionId &&
                event.details.turnId === turnId &&
                event.details.toolCallId === toolCallId,
            )
          );
        }
        if (admitted?.action !== "openclaw.runtime.tool_attempt.admitted") {
          return false;
        }
        // Transcript notification and execution completion are independent.
        // Match the same request across both records before the protected read.
        if (
          requireArgumentLink &&
          !events.some(
            (event) =>
              event.action === "openclaw.runtime.tool_content.linked" &&
              event.details.contentKind === "arguments" &&
              event.details.sessionId === sessionId &&
              event.details.turnId === turnId &&
              event.details.toolCallId === toolCallId &&
              event.details.toolName === toolName,
          )
        ) {
          return false;
        }
        return events.some(
          (event) =>
            event.action === "openclaw.runtime.tool_attempt.completed" &&
            event.details.observedBy === "runtime" &&
            event.details.sessionId === sessionId &&
            event.details.turnId === turnId &&
            event.details.toolCallId === toolCallId &&
            event.details.toolName === toolName &&
            event.details.attemptId === admitted.details.attemptId &&
            event.details.outcome === (expected === "admitted-failure" ? "failed" : "succeeded"),
        );
      });
      return {
        done: value !== undefined,
        value: events,
        state: { actions: events.map(({ action }) => action) },
      };
    },
    minute,
  );
}

export async function enableEmbeddedFileAuditTool(stack: SmokeStack, agent: SmokeAgent) {
  const base = `/namespaces/${stack.namespaceId}`;
  const current = await stack.api("GET", `${base}/agents/${agent.id}`);
  const configurationId = wireField(current, "configurationId");
  assert.ok(typeof configurationId === "string" && configurationId.startsWith("cfg_"));
  const route = `${base}/configurations/${configurationId}`;
  const configuration = await stack.api("GET", route);
  const values = wireField(configuration, "values");
  const expectedGeneration = wireField(configuration, "generation");
  assert.ok(values && typeof values === "object" && !Array.isArray(values));
  assert.ok(typeof expectedGeneration === "number");
  // Keep the first revision's zero-tool configuration. The successor can read workspace files.
  await stack.api("PATCH", route, {
    expectedGeneration,
    values: {
      ...values,
      // Code Mode normally exposes only exec/wait. Keep read directly available
      // so this probe inspects the real read request and its protected argument.
      tools: { codeMode: false, toolSearch: false, allow: ["read"], fs: { workspaceOnly: true } },
    },
  });
}

function workspaceProbeFile(
  stack: SmokeStack,
  gateway: GatewayPod,
  file: string,
  marker: string,
  remove: boolean,
) {
  return kubectl(
    stack,
    [
      "exec",
      "-i",
      "-n",
      gateway.namespace,
      gateway.pod,
      "-c",
      "gateway",
      "--",
      "node",
      "--input-type=module",
      "-",
    ],
    {
      input: `
          import { readFile, rm, writeFile } from "node:fs/promises";
          import { join } from "node:path";
          const config = JSON.parse(await readFile(process.env.OPENCLAW_CONFIG_PATH, "utf8"));
          const workspace = config.agents?.defaults?.workspace ?? "/home/node/.openclaw/workspace";
          const file = join(workspace, ${JSON.stringify(file)});
          if (${remove}) {
            await rm(file, { force: true });
          } else {
            await writeFile(file, ${JSON.stringify(marker)}, { flag: "wx" });
          }
        `,
      timeout: minute,
    },
  );
}

export async function proveEmbeddedFileToolAudit(
  stack: SmokeStack,
  agent: SmokeAgent,
  revisionId: string,
  { readAudit, readMessage }: AuditReader,
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  // OpenClaw refuses to start another turn when an initialized workspace
  // becomes empty. Keep one harmless file until the disposable cluster is
  // removed. Each read still has its own file, which the probe removes.
  await workspaceProbeFile(
    stack,
    gateway,
    `audit-workspace-${randomUUID()}.txt`,
    "Workspace for the installed audit test.",
    false,
  );
  for (const scenario of ["admitted-success", "admitted-failure", "admission-refused"] as const) {
    const id = randomUUID();
    const nonce = `OCE_SMOKE_audit-read-${id}`;
    const file = `audit-probe-${id}.txt`;
    const marker = `AUDIT_TOOL_${randomUUID()}`;
    const fixture = (remove: boolean) => workspaceProbeFile(stack, gateway, file, marker, remove);
    const previousIds = new Set((await readAudit()).events.map(({ id }) => id));
    try {
      // The missing file must reach the read tool. A refusal before dispatch
      // cannot prove that we record errors from an admitted attempt.
      if (scenario !== "admitted-failure") {
        await fixture(false);
      }
      const send = () => gatewayChat(stack, gateway, `Read the workspace test file for ${nonce}`);
      const reply =
        scenario === "admission-refused"
          ? await withRefusedToolAdmission(stack, revisionId, send)
          : await send();
      assert.ok(
        wireField(reply, "content") !== "AUDIT_READ_TOOL_MISSING",
        "embedded: model did not receive the read tool on this revision",
      );
      const expectedReply = {
        "admitted-success": marker,
        "admitted-failure": "AUDIT_READ_FILE_MISSING",
        "admission-refused": "AUDIT_READ_BLOCKED",
      };
      assertChatReply(reply, expectedReply[scenario], agent.label);
      const events = await assertAgentToolAudit(readAudit, {
        label: agent.label,
        revisionId,
        runtimeSource: "openclaw",
        toolName: "read",
        previousIds,
        expected: scenario,
        requireArgumentLink: scenario !== "admission-refused",
      });
      assert.ok(events, "expected tool events after the file request");
      const visible = JSON.stringify(events);
      for (const privateValue of [nonce, file, marker]) {
        assert.ok(
          !visible.includes(privateValue),
          "file-tool audit disclosed private turn content",
        );
      }
      if (scenario !== "admission-refused") {
        // The fixture asks for the unique filename. The stored link must open
        // its path without exposing the file contents or the user's prompt.
        const links = events.filter(
          (event) =>
            event.action === "openclaw.runtime.tool_content.linked" &&
            event.details.toolName === "read" &&
            event.details.contentKind === "arguments",
        );
        assert.equal(links.length, 1, "expected one saved file request for this turn");
        const link = links[0]!;
        const content = await readMessage(link.id);
        assert.deepEqual(wireField(content, "event"), link);
        const message = wireField(content, "message");
        assert.equal(wireField(message, "role"), "assistant");
        assert.deepEqual(wireField(message, "arguments"), { path: file });
        const returned = JSON.stringify(content);
        assert.ok(
          !returned.includes(marker) && !returned.includes(nonce),
          "the protected file request disclosed the file output or original prompt",
        );
      }
    } finally {
      if (scenario !== "admitted-failure") {
        await fixture(true);
      }
    }
  }
  log(
    `${agent.label}: the audit distinguished a successful read, a missing file and a refused attempt`,
  );
}

export async function assertAgentAuditMessage(
  { readMessage, grantContent }: AuditReader,
  event: Awaited<ReturnType<typeof assertAgentTurnAudit>>,
  source: { messageId: string; text: string },
  { checkGrant = false } = {},
) {
  // The Gateway supplies the expected transcript ID, independently of the audit plugin.
  assert.ok(source.messageId, "missing original user message in chat history");
  assert.equal(event.details.messageId, source.messageId, "turn points to the wrong chat message");
  assert.equal(event.details.messageLink, "linked");
  assert.ok(!JSON.stringify(event).includes(source.text), "the audit list exposed message content");
  if (checkGrant) {
    // The same signed-in analyst can list this turn but needs a second grant to open it.
    await assert.rejects(readMessage(event.id), /HTTP 403$/);
    await grantContent();
  }
  const result = await readMessage(event.id);
  assert.deepEqual(wireField(result, "event"), event);
  const message = wireField(result, "message");
  assert.equal(wireField(message, "role"), "user");
  // Avoid putting the transcript in test logs if the response differs.
  assert.ok(wireField(message, "text") === source.text, "the message differs from the original");
}

function codexResponse(nonce: string, responseNumber = 1) {
  const hash = createHash("sha256")
    .update(`openclaw:codex:response-id:v1\0resp_${nonce}_${responseNumber}`)
    .digest("hex");
  return {
    model: `openai-compatible/${defaultAgentModel}`,
    responseIdHash: `sha256:${hash.slice(0, 16)}`,
  };
}

export async function chatCodexWithAudit(
  stack: SmokeStack,
  agent: SmokeAgent,
  revision: string | SubmittedAgentRevision,
  readAudit: () => Promise<AgentAuditPage>,
  context?: "codex-after-stop",
) {
  const revisionId = typeof revision === "string" ? revision : revision.id;
  const previousIds = new Set((await readAudit()).events.map(({ id }) => id));
  const nonce = await chatTurn(stack, agent, revision, context);
  await assertAgentTurnAudit(readAudit, {
    label: agent.label,
    revisionId,
    runtimeSource: "codex",
    ...codexResponse(nonce),
    previousIds,
  });
}

async function gatewayRpc(
  stack: KubernetesAccess,
  { namespace, pod }: GatewayPod,
  method: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  // The runtime CLI uses the Gateway's own credentials. Send the test input on stdin.
  const input = `
    import { execFileSync } from "node:child_process";
    process.stdout.write(execFileSync(process.execPath, ["/app/openclaw.mjs", "gateway", "call",
      ${JSON.stringify(method)}, "--params", ${JSON.stringify(JSON.stringify(params))},
      "--json", "--timeout", "30000"], { timeout: 45000 }));
  `;
  const { stdout } = await kubectl(
    stack,
    ["exec", "-i", "-n", namespace, pod, "-c", "gateway", "--", "node", "--input-type=module", "-"],
    { input, timeout: minute },
  );
  return JSON.parse(stdout) as unknown;
}

async function savedUserMessageIds(
  stack: KubernetesAccess,
  gateway: GatewayPod,
  sessionKey: string,
  sessionId: string,
) {
  const history = await gatewayRpc(stack, gateway, "chat.history", { sessionKey, limit: 10 });
  assert.equal(wireField(history, "sessionId"), sessionId);
  const messages = wireField(history, "messages");
  assert.ok(Array.isArray(messages));
  const users = messages.filter((message) => wireField(message, "role") === "user");
  assert.equal(users.length, 2, "expected two saved user messages");
  function id(message: unknown) {
    const value = wireField(wireField(message, "__openclaw"), "id");
    assert.ok(typeof value === "string" && value.length > 0, "missing saved user message ID");
    return value;
  }
  const first = id(users[0]);
  const second = id(users[1]);
  assert.notEqual(first, second);
  return { first, second };
}

function openHttpChat(
  stack: KubernetesAccess & Pick<LocalSetup, "api">,
  agent: SmokeAgent,
  nonce = `OCE_SMOKE_${randomUUID()}`,
) {
  const signal = stack.commandOptions?.signal;
  const user = `audit-http-${randomUUID()}`;
  const text = `Reply with exactly this nonce and no other text: ${nonce}`;

  function post(inputs: string[], expectedStatus: number, streaming = false) {
    const timeout = AbortSignal.timeout(3 * minute);
    return stack.api(
      "POST",
      `/agents/${agent.id}/chat`,
      {
        user,
        messages: inputs.map((content) => ({ role: "user", content })),
        ...(streaming ? { stream: true } : {}),
      },
      {
        response: streaming ? "chat_stream" : "chat",
        expectedStatus,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      },
    );
  }
  async function respond(inputs = [text]) {
    const response = await post(inputs, 200);
    const requestId = wireField(response, "requestId");
    assert.ok(typeof requestId === "string" && requestId.length > 0);
    const result = wireField(response, "body");
    const choices = wireField(result, "choices");
    assert.ok(Array.isArray(choices) && choices.length === 1);
    const reply = wireField(choices[0], "message");
    assertAssistantReply(reply, nonce, agent.label);
    const turnId = wireField(result, "id");
    assert.ok(typeof turnId === "string" && turnId.length > 0);
    return { turnId, requestId };
  }
  async function send(inputs = [text]) {
    return (await respond(inputs)).turnId;
  }
  async function respondStream(inputs = [text]) {
    const response = await post(inputs, 200, true);
    const requestId = wireField(response, "requestId");
    const body = wireField(response, "body");
    assert.ok(typeof requestId === "string" && requestId.length > 0);
    assert.ok(typeof body === "string");
    const frames = body
      .split(/\r?\n\r?\n/u)
      .flatMap((frame) => frame.split(/\r?\n/u).filter((line) => line.startsWith("data:")));
    assert.ok(
      frames.some((frame) => frame.slice(5).trim() === "[DONE]"),
      "stream has no final marker",
    );
    const chunks = frames
      .map((frame) => frame.slice(5).trim())
      .filter((data) => data !== "[DONE]")
      .map((data): unknown => JSON.parse(data));
    assert.ok(chunks.length > 0, "stream has no completion chunk");
    const turnId = wireField(chunks[0], "id");
    assert.ok(typeof turnId === "string" && turnId.length > 0);
    let content = "";
    for (const chunk of chunks) {
      assert.equal(wireField(chunk, "id"), turnId, "stream changed its completion ID");
      const choices = wireField(chunk, "choices");
      assert.ok(Array.isArray(choices));
      for (const choice of choices) {
        const delta = wireField(choice, "delta");
        const part = delta && wireField(delta, "content");
        if (typeof part === "string") {
          content += part;
        }
      }
    }
    assert.ok(content === nonce, "stream content differs from the model reply");
    return { requestId, turnId };
  }
  return { nonce, text, send, respond, respondStream, expectUnavailable: () => post([text], 503) };
}

async function httpMessageIds(stack: KubernetesAccess, gateway: GatewayPod, sessionId: string) {
  const session = await gatewayRpc(stack, gateway, "sessions.resolve", { sessionId });
  assert.equal(wireField(session, "ok"), true);
  const sessionKey = wireField(session, "key");
  assert.ok(typeof sessionKey === "string" && sessionKey.length > 0);
  return savedUserMessageIds(stack, gateway, sessionKey, sessionId);
}

async function recoverCodexTurn(
  stack: KubernetesAccess & Pick<LocalSetup, "state">,
  gateway: GatewayPod,
  revisionId: string,
  reader: AuditReader,
  send: () => Promise<string>,
) {
  const queue = (...args: string[]) =>
    kubectl(stack, [
      "exec",
      "-n",
      gateway.namespace,
      gateway.pod,
      "-c",
      "gateway",
      "--",
      "node",
      "/app/oce-plugins/oce-runtime-audit/sink.mjs",
      ...args,
    ]);
  async function heldIds() {
    const { stdout } = await queue("status");
    const held = wireField(JSON.parse(stdout), "held");
    assert.ok(Array.isArray(held));
    return held.map((event) => {
      assert.equal(wireField(event, "status"), 401);
      const id = wireField(event, "eventId");
      assert.ok(typeof id === "string" && id.length > 0);
      return id;
    });
  }
  // The same HTTP chat must still answer while the listener rejects its Gateway.
  const { turnId, ids } = await withRejectedAuditCredential(stack, revisionId, async () => {
    const turnId = await send();
    const ids = await waitFor(
      "Codex turn start, model attempt, response and result held after HTTP 401",
      async () => {
        const held = await heldIds();
        return { done: held.length >= 4, value: held, state: { held: held.length } };
      },
      minute,
    );
    assert.ok(ids);
    return { turnId, ids };
  });
  const page = await reader.readAudit();
  assert.ok(
    !page.events.some(
      (event) =>
        event.event === "runtime_activity" &&
        "turnId" in event.details &&
        event.details.turnId === turnId,
    ),
    "the listener accepted a record before manual recovery",
  );
  // Restoring the credential and retrying one record must leave the others held.
  await queue("retry", ids[0]!);
  assert.deepEqual(await heldIds(), ids.slice(1));
  for (const id of ids.slice(1)) {
    await queue("retry", id);
  }
  return turnId;
}

export async function checkHttpTurnAudit(
  stack: KubernetesAccess & Pick<LocalSetup, "api" | "state">,
  agent: SmokeAgent,
  revisionId: string,
  reader: AuditReader,
  runtime: SmokeRuntime,
  countModelRequests = async () =>
    (await modelEvents()).filter(
      ({ event, caller }) => event === "request" && caller === agent.label,
    ).length,
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  const chat = openHttpChat(stack, agent);
  const { nonce, text } = chat;
  async function readTurn(responseNumber: number, turnId: string, startId?: string) {
    if (runtime !== "dedicated-openclaw") {
      await assertModelAnswered(nonce, agent.label, responseNumber);
    }
    return assertAgentTurnAudit(reader.readAudit, {
      label: agent.label,
      revisionId,
      runtimeSource: runtime === "codex" ? "codex" : "openclaw",
      turnId,
      ...(startId ? { startId } : {}),
      ...(runtime === "codex" ? codexResponse(nonce, responseNumber) : {}),
      ...(runtime === "embedded-openclaw" ? { model: defaultAgentModel } : {}),
    });
  }

  // The first HTTP request creates the session. The next request reuses it.
  const firstId = await checkHttpChatDelivery(
    stack,
    revisionId,
    chat.respond,
    chat.expectUnavailable,
    countModelRequests,
  );
  log(
    `${agent.label}: HTTP chat continued during audit delivery failure and all four records arrived once`,
  );
  const first = await readTurn(1, firstId);
  const sessionId = first.details.sessionId;
  // Keep PostgreSQL rejecting the turn start until the second HTTP reply arrives.
  const before = await countModelRequests();
  const { turn, refusedId } = await withRefusedTurnWrite(stack, revisionId, async () => {
    const response = await chat.respond();
    const requests = await countModelRequests();
    assert.ok(requests > before, `${agent.label}: the turn did not reach the model`);
    return { ...response, requests };
  });
  // Recovery must deliver the original event once without repeating the model request.
  const second = await readTurn(2, turn.turnId, refusedId);
  assert.equal(
    await countModelRequests(),
    turn.requests,
    `${agent.label}: audit delivery repeated a model request`,
  );
  log(`${agent.label}: chat succeeded during audit failure and the original record arrived once`);
  assert.notEqual(first.details.turnId, second.details.turnId);
  assert.equal(second.details.sessionId, sessionId);
  const ids = await httpMessageIds(stack, gateway, sessionId);
  await assertAgentAuditMessage(reader, first, { messageId: ids.first, text });
  await assertAgentAuditMessage(reader, second, { messageId: ids.second, text });
  await assertHttpChatAudit(reader, { ...turn, revisionId, messageCount: 1, text });
  log(`${agent.label}: OCC HTTP turn events matched the saved user messages`);
  if (runtime === "codex") {
    const beforeRetry = await countModelRequests();
    const turnId = await recoverCodexTurn(stack, gateway, revisionId, reader, chat.send);
    const recovered = await readTurn(3, turnId);
    assert.equal(recovered.details.sessionId, sessionId);
    assert.equal(await countModelRequests(), beforeRetry + 1, "manual retry repeated the chat");
    log(`${agent.label}: recovered the held turn with the Gateway retry command`);
  } else {
    // An HTTP turn can have a reply even when it has no single original user message.
    const response = await chat.respondStream(["An earlier user message.", text]);
    const combined = await readTurn(3, response.turnId);
    assert.equal(combined.details.messageId, undefined);
    assert.equal(combined.details.messageLink, "unknown");
    await assert.rejects(reader.readMessage(combined.id), /HTTP 404$/);
    await assertHttpChatAudit(reader, { ...response, revisionId, messageCount: 2, text });
  }

  // The audit row remains, but a deleted chat can no longer return its text.
  const session = await gatewayRpc(stack, gateway, "sessions.resolve", { sessionId });
  const key = wireField(session, "key");
  assert.ok(typeof key === "string" && key.length > 0);
  await gatewayRpc(stack, gateway, "sessions.delete", { key, expectedSessionId: sessionId });
  await assert.rejects(reader.readMessage(second.id), (error: unknown) =>
    error instanceof Error ? wireField(error, "reason") === "message_unavailable" : false,
  );
}

async function connectedNodeIds(stack: KubernetesAccess, gateway: GatewayPod) {
  const nodes = wireField(await gatewayRpc(stack, gateway, "node.list", {}), "nodes");
  assert.ok(Array.isArray(nodes));
  return nodes
    .filter((node) => wireField(node, "paired") === true && wireField(node, "connected") === true)
    .map((node) => wireField(node, "nodeId"));
}

// A dedicated workspace reconnects only after the replacement Gateway is ready.
export async function waitForAuditMode(
  stack: KubernetesAccess,
  agent: SmokeAgent,
  revisionId: string,
  runtime: SmokeRuntime,
  enabled: boolean,
) {
  await waitFor(
    `${agent.label} Gateway to apply audit=${enabled} on ${revisionId}`,
    async () => {
      const pods = await readyGatewayPods(stack, agent.id, revisionId);
      const hasAuditCredential = pods[0]?.spec?.volumes?.some(
        ({ name, secret }) => name === "runtime-audit" && !!secret?.secretName,
      );
      if (pods.length !== 1 || hasAuditCredential !== enabled) {
        return { done: false };
      }
      if (runtime !== "embedded-openclaw") {
        const { namespace, name } = pods[0]!.metadata;
        const nodes = await connectedNodeIds(stack, { namespace, pod: name });
        return { done: nodes.length > 0, state: { connectedNodes: nodes.length } };
      }
      return { done: true };
    },
    3 * minute,
  );
}

export async function startAuditSwitchChat(
  stack: SmokeStack,
  agent: SmokeAgent,
  revisionId: string,
  reader: AuditReader,
  runtime: SmokeRuntime,
) {
  const chat = openHttpChat(stack, agent);
  async function auditedTurn() {
    return assertAgentTurnAudit(reader.readAudit, {
      label: agent.label,
      revisionId,
      runtimeSource: runtime === "codex" ? "codex" : "openclaw",
      turnId: await chat.send(),
    });
  }
  async function revisions() {
    const path = `/namespaces/${stack.namespaceId}/agents/${agent.id}/revisions`;
    const items = await stack.api("GET", path);
    assert.ok(Array.isArray(items));
    return items.map((item) => wireField(item, "id"));
  }
  const original = await auditedTurn();
  const { sessionId, messageId } = original.details;
  assert.ok(messageId);
  const ids = await revisions();
  let disabledTurnId: string;
  return {
    async whileDisabled() {
      await waitForAuditMode(stack, agent, revisionId, runtime, false);
      const before = await runtimeAuditRowCount(stack, revisionId);
      disabledTurnId = await chat.send();
      assert.equal(await runtimeAuditRowCount(stack, revisionId), before);
    },
    async afterEnable() {
      await waitForAuditMode(stack, agent, revisionId, runtime, true);
      // History must include both messages, including the one sent with audit off.
      const gateway = await readyGateway(stack, agent.id, revisionId);
      const history = await httpMessageIds(stack, gateway, sessionId);
      assert.equal(history.first, messageId);
      await assertAgentAuditMessage(reader, original, { messageId, text: chat.text });
      const current = await auditedTurn();
      assert.equal(current.details.sessionId, sessionId);
      assert.deepEqual(await revisions(), ids);
      // Re-enabling audit must not deliver records for a turn sent while it was off.
      const page = await reader.readAudit();
      assert.ok(
        !page.events.some(
          (event) =>
            event.event === "runtime_activity" &&
            "turnId" in event.details &&
            event.details.turnId === disabledTurnId,
        ),
      );
      log(`${agent.label}: audit stopped and resumed on the same revision and chat`);
    },
  };
}

export async function checkLinkedChat(
  stack: SmokeStack,
  agent: SmokeAgent,
  revisionId: string,
  reader: AuditReader,
  runtimeSource: "codex" | "openclaw",
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  const sessionKey = `agent:main:message-${randomUUID()}`;
  async function send(idempotencyKey: string, turnId = idempotencyKey) {
    const nonce = `OCE_SMOKE_${randomUUID()}`;
    const text = `Reply with exactly ${nonce} and no other text.`;
    const sent = await gatewayRpc(stack, gateway, "chat.send", {
      sessionKey,
      idempotencyKey,
      message: text,
    });
    assert.equal(wireField(sent, "runId"), idempotencyKey);
    const turn = await assertAgentTurnAudit(reader.readAudit, {
      revisionId,
      runtimeSource,
      label: agent.label,
      turnId,
      ...(runtimeSource === "codex" ? codexResponse(nonce) : { model: defaultAgentModel }),
    });
    return { turn, text };
  }
  const first = await send(randomUUID());
  // The Gateway accepts caller keys with spaces and more than 256 characters.
  // Audit must accept the chat and use the same digest in each event for that turn.
  const callerKey = `caller ${randomUUID()} ${"x".repeat(300)}`;
  const digest = createHash("sha256").update(JSON.stringify(callerKey)).digest("hex");
  const second = await send(callerKey, `sha256:${digest}`);
  assert.equal(second.turn.details.sessionId, first.turn.details.sessionId);
  // Opening the earlier event after a follow-up must return the first user message.
  const ids = await savedUserMessageIds(stack, gateway, sessionKey, first.turn.details.sessionId);
  await assertAgentAuditMessage(
    reader,
    first.turn,
    { messageId: ids.first, text: first.text },
    { checkGrant: true },
  );
  await assertAgentAuditMessage(reader, second.turn, { messageId: ids.second, text: second.text });
  log(`${agent.label}: both audit messages matched their chats after the content grant`);
  return first;
}

async function checkModelRetry(
  label: string,
  {
    nonce,
    runId,
    events,
  }: {
    nonce: string;
    runId: string;
    events: () => Promise<AgentAuditPage["events"]>;
  },
  status: 400 | 503 | "TRANSPORT_ERROR" = 503,
) {
  const codex = label === "codex";
  // The provider records session recaps separately. Every embedded chat
  // request, including its retry, must have an independently verified ID.
  const provider = (await modelEvents()).filter(
    (event) => event.caller === label && event.text === nonce,
  );
  const requests = provider.filter(
    (event) =>
      event.event === "request" ||
      event.event === "audit-provider-retry" ||
      event.event === "audit-provider-transport",
  );
  const providerResults = provider.filter(
    (event) =>
      event.event === "turn-answered" ||
      event.event === "audit-provider-retry" ||
      event.event === "audit-provider-transport",
  );
  assert.deepEqual(
    requests.map((e) => e.transport),
    requests.map(() => "https"),
  );
  assert.equal(providerResults.length, requests.length, "the provider missed a request result");
  if (!codex) {
    assert.ok(
      requests.every((event) => event.attemptId !== undefined),
      "missing attempt ID",
    );
    assert.deepEqual(
      providerResults.map((e) => e.attemptId),
      requests.map((e) => e.attemptId),
      "provider results did not follow their requests",
    );
  }
  const expected = providerResults.map((event) =>
    event.event === "audit-provider-transport" ? "TRANSPORT_ERROR" : event.status,
  );
  if (codex) {
    assert.deepEqual(expected, [200, status, 200]);
  }
  assert.deepEqual(
    expected.filter((result) => result !== 200),
    [status],
  );
  assert.equal(expected[expected.indexOf(status) + 1], 200, "the failed request was not retried");
  const toolResults = provider.filter((event) => event.event === "audit-tool-result");
  assert.equal(toolResults.length, requests.length - 1);
  assert.ok(toolResults.every((event) => wireField(event, "verified") === true));
  const recorded = await waitFor(
    `${label} model attempts after HTTP ${status}`,
    async () => {
      const turn = (await events())
        .filter((event) => event.event === "runtime_activity")
        .filter(({ details }) => "turnId" in details && details.turnId === runId);
      const attemptEvents = turn.filter(
        (e) => e.action === "openclaw.runtime.model_attempt.observed",
      );
      const attempts = attemptEvents.map((e) => e.details);
      const responses = turn
        .filter((e) => e.action === "openclaw.runtime.model_response.observed")
        .map((e) => e.details);
      const starts = turn.filter((e) => e.action === "openclaw.runtime.model_call.started");
      const results = turn.filter((e) => e.action === "openclaw.runtime.model_call.completed");
      const callCount = new Set(attempts.map((e) => e.modelCallId)).size;
      return {
        done:
          attempts.length >= requests.length &&
          (codex
            ? responses.length >= expected.filter((result) => result === 200).length &&
              starts.length >= callCount
            : starts.length >= callCount && results.length >= callCount),
        state: {
          attempts: attempts.length,
          responses: responses.length,
          starts: starts.length,
          results: results.length,
        },
        value: { attempts, attemptEvents, responses, starts, results },
      };
    },
    minute,
  );
  assert.ok(recorded);
  const { attempts, attemptEvents, responses, starts, results } = recorded;
  assert.equal(attempts.length, requests.length, "audit must contain every provider attempt once");
  assert.equal(new Set(attempts.map((e) => e.modelAttemptId)).size, requests.length);
  const chronological = codex
    ? [...attemptEvents].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
    : requests.map(({ attemptId }) => {
        const match = attemptEvents.find((event) => event.details.modelAttemptId === attemptId);
        assert.ok(match, "the provider attempt has no audit record for this turn");
        return match;
      });
  assert.ok(
    chronological.every(
      (event, index) => index === 0 || chronological[index - 1]!.occurredAt <= event.occurredAt,
    ),
    "audit outcomes did not follow provider request order",
  );
  assert.deepEqual(
    chronological.map((event) => event.details.failureCode ?? event.details.httpStatus),
    expected,
    "audit outcomes did not match the provider results",
  );
  for (const event of chronological) {
    assert.equal(event.outcome, event.details.httpStatus === 200 ? "success" : "failure");
  }
  assert.ok(
    attempts.every(
      (e) => e.provider === (codex ? "codex" : "openai") && e.model === defaultAgentModel,
    ),
  );
  const ids = [...new Set(attempts.map((e) => e.modelCallId))].sort();
  const refusedEvent = attemptEvents.find((e) =>
    status === "TRANSPORT_ERROR"
      ? e.details.failureCode === status
      : e.details.httpStatus === status,
  );
  assert.ok(refusedEvent);
  assert.equal(refusedEvent.outcome, "failure");
  const refused = refusedEvent.details;
  assert.ok(refused);
  if (status === "TRANSPORT_ERROR") {
    assert.equal(refused.httpStatus, undefined);
  }
  assert.equal(refused.attempt, 1);
  const retry = chronological[expected.indexOf(status) + 1]!.details;
  if (status === 400 || (codex && status === 503)) {
    assert.equal(retry.modelCallId, refused.modelCallId, "retry must belong to the same call");
  }
  const accepted = attempts.filter((e) => e.httpStatus === 200);
  assert.ok(
    new Set(accepted.map((e) => e.modelCallId)).size >= 2,
    "two successful calls are required",
  );
  const sequence = new Map<string, number>();
  for (const { details } of chronological) {
    const attempt = (sequence.get(details.modelCallId) ?? 0) + 1;
    assert.equal(details.attempt, attempt, "model call attempt numbers must be consecutive");
    sequence.set(details.modelCallId, attempt);
  }
  if (!codex) {
    assert.deepEqual(starts.map((e) => e.details.modelCallId).sort(), ids);
    assert.deepEqual(results.map((e) => e.details.modelCallId).sort(), ids);
    for (const { details } of results) {
      const retryWithinCall = accepted.some((e) => e.modelCallId === refused.modelCallId);
      const failed: boolean = !retryWithinCall && details.modelCallId === refused.modelCallId;
      assert.equal(details.outcome, failed ? "failed" : "succeeded");
    }
    log(`${label}: ${attempts.length} model attempts matched ${ids.length} calls after ${status}`);
    return;
  }
  assert.equal(starts.length, ids.length);
  assert.deepEqual(starts.map((e) => e.details.modelCallId).sort(), ids);
  assert.equal(results.length, 0, "Codex did not report a model call end");
  const first = codexResponse(nonce);
  assert.ok(responses.every((e) => e.provider === "codex" && e.model === first.model));
  assert.deepEqual(
    responses.map((e) => e.responseIdHash).sort(),
    [first.responseIdHash, codexResponse(nonce, 2).responseIdHash].sort(),
  );
  log(
    `${label}: ${attempts.length} model attempts and ${responses.length} response IDs matched the same tool turn`,
  );
}

export async function proveEmbeddedRetries(
  stack: SmokeStack,
  agent: SmokeAgent,
  revisionId: string,
  readAudit: () => Promise<AgentAuditPage>,
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  for (const { status, scenario } of [
    { status: 503, scenario: "retry" },
    { status: 400, scenario: "repair" },
    { status: "TRANSPORT_ERROR", scenario: "transport" },
  ] as const) {
    // The provider sees the digest in the nonce. Only a real workspace read
    // supplies the random preimage. No shell or Code Mode permission is needed.
    const marker = `AUDIT_TOOL_${randomUUID()}`;
    const digest = createHash("sha256").update(marker).digest("hex").slice(0, 20);
    const nonce = `OCE_SMOKE_${scenario}-${digest}`;
    const file = `audit-retry-${digest}.txt`;
    const chat = openHttpChat(stack, agent, nonce);
    const send = async () => {
      await workspaceProbeFile(stack, gateway, file, marker, false);
      try {
        return await chat.send();
      } finally {
        await workspaceProbeFile(stack, gateway, file, marker, true);
      }
    };
    // PostgreSQL rejects the start until the caller receives the successful reply.
    const { turn: runId, refusedId } =
      status === 503
        ? await withRefusedTurnWrite(stack, revisionId, send)
        : { turn: await send(), refusedId: undefined };
    const turn = await assertAgentTurnAudit(readAudit, {
      label: agent.label,
      revisionId,
      runtimeSource: "openclaw",
      turnId: runId,
      model: defaultAgentModel,
      ...(refusedId ? { startId: refusedId } : {}),
    });
    const events = async () =>
      (await readAudit()).events.filter(
        (e) =>
          e.event === "runtime_activity" &&
          e.details.agentRevisionId === revisionId &&
          e.details.runtimeSource === "openclaw" &&
          e.details.sessionId === turn.details.sessionId,
      );
    await checkModelRetry(agent.label, { nonce, runId, events }, status);
  }
}

async function runtimeAuditQueueStatus(stack: KubernetesAccess, gateway: GatewayPod) {
  const { stdout } = await kubectl(stack, [
    "exec",
    "-n",
    gateway.namespace,
    gateway.pod,
    "-c",
    "gateway",
    "--",
    "node",
    "/app/oce-plugins/oce-runtime-audit/sink.mjs",
    "status",
  ]);
  const status = JSON.parse(stdout);
  const pending = wireField(status, "pending");
  const held = wireField(status, "held");
  const otherScope = wireField(status, "otherScope");
  assert.ok(Number.isSafeInteger(pending) && Number(pending) >= 0);
  assert.ok(Array.isArray(held));
  assert.ok(Number.isSafeInteger(otherScope) && Number(otherScope) >= 0);
  return {
    pending: Number(pending),
    held: held.length,
    otherScope: Number(otherScope),
    current: Number(pending) + held.length,
  };
}

interface QueuedRuntimeObservation {
  revisionId: string;
  source: string;
  eventId: string;
  action: string;
  occurredAt: string;
  sessionId: string | null;
  turnId: string | null;
  modelCallId: string | null;
  modelAttemptId: string | null;
}

type RuntimeAuditEntry = Extract<AgentAuditPage["events"][number], { event: "runtime_activity" }>;

async function queuedRuntimeObservations(stack: KubernetesAccess, gateway: GatewayPod) {
  // Read only the observation identity. Do not export signed bodies, signatures,
  // tokens, model content, or the producer's private signing key from the Pod.
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync('/home/node/.openclaw/state/pending-runtime-audit/observations.sqlite', { readOnly: true });
    const rows = db.prepare(\`SELECT revision_id AS revisionId, source,
      json_extract(body, '$.eventId') AS eventId,
      json_extract(body, '$.action') AS action,
      json_extract(body, '$.occurredAt') AS occurredAt,
      json_extract(body, '$.sessionId') AS sessionId,
      json_extract(body, '$.turnId') AS turnId,
      json_extract(body, '$.modelCallId') AS modelCallId,
      json_extract(body, '$.modelAttemptId') AS modelAttemptId
      FROM observations ORDER BY rowid\`).all();
    db.close();
    process.stdout.write(JSON.stringify(rows));
  `;
  const { stdout } = await kubectl(stack, [
    "exec",
    "-n",
    gateway.namespace,
    gateway.pod,
    "-c",
    "gateway",
    "--",
    "node",
    "--input-type=module",
    "-e",
    script,
  ]);
  const rows: unknown = JSON.parse(stdout);
  assert.ok(Array.isArray(rows));
  for (const row of rows) {
    for (const field of ["revisionId", "source", "eventId", "action", "occurredAt"]) {
      assert.equal(typeof wireField(row, field), "string", `queued observation has no ${field}`);
    }
  }
  return rows as QueuedRuntimeObservation[];
}

function observationIdentity(event: QueuedRuntimeObservation) {
  return JSON.stringify([
    event.revisionId,
    event.source,
    event.action,
    event.occurredAt.replace(/Z$/, "000Z"),
    event.sessionId,
    event.turnId,
    event.modelCallId,
    event.modelAttemptId,
  ]);
}

function auditIdentity(event: RuntimeAuditEntry) {
  return JSON.stringify([
    event.details.agentRevisionId,
    event.details.runtimeSource,
    event.action,
    event.occurredAt,
    wireField(event.details, "sessionId") ?? null,
    wireField(event.details, "turnId") ?? null,
    wireField(event.details, "modelCallId") ?? null,
    wireField(event.details, "modelAttemptId") ?? null,
  ]);
}

async function fillRuntimeAuditQueue(
  stack: SmokeStack & KubernetesAccess,
  agent: SmokeAgent,
  gateway: GatewayPod,
) {
  let queued = 0;
  let lastTurn = "";
  for (let turns = 0; queued < 256 && turns < 80; turns += 8) {
    for (let pair = 0; pair < 4; pair++) {
      const sent = await Promise.all([
        openHttpChat(stack, agent).send(),
        openHttpChat(stack, agent).send(),
      ]);
      lastTurn = sent[1]!;
    }
    queued = (await runtimeAuditQueueStatus(stack, gateway)).current;
  }
  assert.equal(queued, 256, "real chat events did not fill the revision queue");
  return lastTurn;
}

async function assertRuntimeOverflowChat(
  stack: SmokeStack & KubernetesAccess,
  agent: SmokeAgent,
  gateway: GatewayPod,
) {
  const since = new Date().toISOString();
  const last = openHttpChat(stack, agent);
  const turn = await last.send();
  const requests = (await modelEvents(stack.commandOptions)).filter(
    (event) =>
      event.event === "request" && event.caller === agent.label && event.text === last.nonce,
  );
  assert.equal(requests.length, 1, "the chat was repeated while the runtime queue was full");
  const { stdout } = await kubectl(stack, [
    "logs",
    "-n",
    gateway.namespace,
    gateway.pod,
    "-c",
    "gateway",
    `--since-time=${since}`,
  ]);
  assert.match(
    stdout,
    /The Gateway could not queue a runtime audit event\. The record is missing\./,
  );
  return { turn, nonce: last.nonce };
}

export async function proveRuntimeAuditQueueFull(
  stack: SmokeStack & KubernetesAccess,
  agent: SmokeAgent,
  revisionId: string,
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  const queueStatus = async () => (await runtimeAuditQueueStatus(stack, gateway)).current;
  await waitFor(
    "the embedded runtime audit queue to drain",
    async () => ({
      done: (await queueStatus()) === 0,
    }),
    minute,
  );

  let rowsBeforeRecovery = 0;
  const bounded = AbortSignal.timeout(2 * minute);
  const signal = stack.commandOptions?.signal
    ? AbortSignal.any([stack.commandOptions.signal, bounded])
    : bounded;
  const exercise = { ...stack, commandOptions: { ...stack.commandOptions, signal } };
  // The real PostgreSQL refusal blocks the first queued turn event. Later turns
  // must still run while their own runtime events fill the Gateway's disk queue.
  await withRefusedTurnWrite(stack, revisionId, async () => {
    await fillRuntimeAuditQueue(exercise, agent, gateway);
    rowsBeforeRecovery = Number(await runtimeAuditRowCount(stack, revisionId));
    const { turn } = await assertRuntimeOverflowChat(exercise, agent, gateway);
    assert.equal(await queueStatus(), 256, "the full queue exceeded its limit");
    return turn;
  });

  await waitFor(
    "the full runtime audit queue to recover",
    async () => {
      const queued = await queueStatus();
      return { done: queued === 0, state: { queued } };
    },
    2 * minute,
  );
  const rowsAfterRecovery = Number(await runtimeAuditRowCount(stack, revisionId));
  assert.equal(
    rowsAfterRecovery - rowsBeforeRecovery,
    256,
    "recovery did not save each queued event once",
  );
  log(`${agent.label}: a full runtime queue preserved chat and recovered 256 events`);
}

export async function proveRuntimeAuditAgentCapacity(
  stack: SmokeStack & KubernetesAccess,
  agent: SmokeAgent,
  revisionId: string,
  reader: Pick<AuditReader, "readAudit" | "readAllAudit">,
) {
  const bounded = AbortSignal.timeout(6 * minute);
  const signal = stack.commandOptions?.signal
    ? AbortSignal.any([stack.commandOptions.signal, bounded])
    : bounded;
  const exercise = { ...stack, commandOptions: { ...stack.commandOptions, signal } };

  const before = await runtimeAuditIds(exercise, revisionId, exercise.commandOptions);
  const result = await withRefusedAgentRuntimeWrites(
    exercise,
    agent.id,
    async ({ refused, refuseRevision }) => {
      const firstGateway = await readyGateway(exercise, agent.id, revisionId);
      await fillRuntimeAuditQueue(exercise, agent, firstGateway);
      const first = await queuedRuntimeObservations(exercise, firstGateway);
      assert.equal(first.length, 256);
      assert.ok(first.every((event) => event.revisionId === revisionId));

      // A normal deployment replaces the producer Pod and revokes its bearer.
      // The replacement must retain the signed observations on the Agent volume.
      const second = await deployAgent(exercise, agent, undefined, signal);
      assert.notEqual(second, revisionId);
      await expectNoRuntimeAuditGrant(exercise, revisionId);
      const secondGateway = await readyGateway(exercise, agent.id, second);
      assert.notEqual(secondGateway.pod, firstGateway.pod);
      assert.deepEqual(await runtimeAuditQueueStatus(exercise, secondGateway), {
        pending: 0,
        held: 0,
        otherScope: 256,
        current: 0,
      });
      await fillRuntimeAuditQueue(exercise, agent, secondGateway);
      const both = await queuedRuntimeObservations(exercise, secondGateway);
      assert.equal(both.length, 512);
      assert.deepEqual(
        new Set(
          both.filter((event) => event.revisionId === revisionId).map((event) => event.eventId),
        ),
        new Set(first.map((event) => event.eventId)),
        "the first producer's observation IDs changed after Pod replacement",
      );
      assert.equal(both.filter((event) => event.revisionId === second).length, 256);

      const third = await deployAgent(exercise, agent, undefined, signal);
      assert.notEqual(third, second);
      await expectNoRuntimeAuditGrant(exercise, second);
      const gateway = await readyGateway(exercise, agent.id, third);
      assert.notEqual(gateway.pod, secondGateway.pod);
      assert.deepEqual(await runtimeAuditQueueStatus(exercise, gateway), {
        pending: 0,
        held: 0,
        otherScope: 512,
        current: 0,
      });
      const retained = await queuedRuntimeObservations(exercise, gateway);
      assert.deepEqual(
        new Set(retained.map((event) => event.eventId)),
        new Set(both.map((event) => event.eventId)),
        "the second Pod replacement changed the original observation IDs",
      );
      const overflow = await assertRuntimeOverflowChat(exercise, agent, gateway);
      assert.deepEqual(await runtimeAuditQueueStatus(exercise, gateway), {
        pending: 0,
        held: 0,
        otherScope: 512,
        current: 0,
      });
      await refuseRevision(revisionId);
      await waitFor(
        "the permitted predecessor to recover while the first revision remains refused",
        async () => {
          const status = await runtimeAuditQueueStatus(exercise, gateway);
          return { done: status.otherScope === 256 && status.current === 0, state: status };
        },
        2 * minute,
      );
      const servingTurn = await openHttpChat(exercise, agent).send();
      const servingEvents = await waitFor(
        "current revision runtime evidence while predecessor replay still fails",
        async () => {
          const events = (await reader.readAudit(signal)).events.filter(
            (event): event is RuntimeAuditEntry =>
              event.event === "runtime_activity" &&
              event.details.agentRevisionId === third &&
              wireField(event.details, "turnId") === servingTurn,
          );
          return {
            done:
              events.some((event) => event.action === "openclaw.runtime.turn.started") &&
              events.some((event) => event.action === "openclaw.runtime.turn.completed"),
            value: events,
          };
        },
        minute,
      );
      assert.ok(servingEvents);
      const currentIds = await runtimeAuditIds(exercise, third, exercise.commandOptions);
      assert.ok(
        servingEvents.every((event) => currentIds.has(event.id)),
        "current turn audit did not reach PostgreSQL",
      );
      const blocked = await queuedRuntimeObservations(exercise, gateway);
      assert.equal(blocked.filter((event) => event.revisionId === revisionId).length, 256);
      assert.equal(blocked.filter((event) => event.revisionId === second).length, 0);
      const refusedIds = await refused();
      assert.ok(refusedIds.size > 0, "PostgreSQL did not refuse an actual runtime insert");
      return { second, third, gateway, retained, refusedIds, overflow };
    },
  );

  // The current Gateway must replay the old signed rows after PostgreSQL
  // recovers, although both original producer grants and Pods are gone.
  const draining = await waitFor(
    "retired-revision replay to start while a backlog remains",
    async () => {
      const status = await runtimeAuditQueueStatus(exercise, result.gateway);
      return {
        done: status.otherScope > 0 && status.otherScope < 256,
        value: status.otherScope,
        state: status,
      };
    },
    minute,
    { sleep: (duration) => delay(Math.min(duration, 200)) },
  );
  assert.ok(draining && draining > 0);
  // Start real current-revision traffic after the old backlog has begun to
  // drain. New rows must not prevent older signed rows from making progress.
  await Promise.all([
    openHttpChat(exercise, agent).send(),
    openHttpChat(exercise, agent).send(),
    waitFor(
      "older signed rows to progress during current-revision traffic",
      async () => {
        const status = await runtimeAuditQueueStatus(exercise, result.gateway);
        return { done: status.otherScope < draining, state: status };
      },
      minute,
      { sleep: (duration) => delay(Math.min(duration, 200)) },
    ),
  ]);
  await waitFor(
    "signed runtime observations from retired revisions to recover",
    async () => {
      const status = await runtimeAuditQueueStatus(exercise, result.gateway);
      return {
        done: status.pending === 0 && status.held === 0 && status.otherScope === 0,
        state: status,
      };
    },
    3 * minute,
  );
  const apiEvents = (await reader.readAllAudit(signal)).filter(
    (event) => event.event === "runtime_activity",
  );
  const wanted = new Set(result.retained.map(observationIdentity));
  assert.equal(wanted.size, 512, "the queued observation identities are not unique");
  const recovered = apiEvents.filter((event) => wanted.has(auditIdentity(event)));
  assert.equal(
    recovered.length,
    512,
    "the Agent audit API did not return all original observations once",
  );
  assert.deepEqual(new Set(recovered.map(auditIdentity)), wanted);
  for (const revision of [revisionId, result.second]) {
    const projected = recovered.filter((event) => event.details.agentRevisionId === revision);
    assert.equal(projected.length, 256, `the API changed the original revision ${revision}`);
    const persisted = await runtimeAuditIds(exercise, revision, exercise.commandOptions);
    if (revision === revisionId) {
      for (const id of before) {
        persisted.delete(id);
      }
    }
    assert.deepEqual(new Set(projected.map((event) => event.id)), persisted);
    for (const id of result.refusedIds.get(revision) ?? []) {
      assert.ok(persisted.has(id), `the refused audit ID ${id} changed during replay`);
    }
  }
  assert.equal(
    (await modelEvents(exercise.commandOptions)).filter(
      (event) =>
        event.event === "request" &&
        event.caller === agent.label &&
        event.text === result.overflow.nonce,
    ).length,
    1,
    "audit recovery repeated the chat request",
  );
  log(
    `${agent.label}: chat continued at capacity and all 512 retired-revision observations recovered once`,
  );
  return result.third;
}

export async function proveEmbeddedProtocols(
  stack: SmokeStack,
  agent: SmokeAgent,
  readAudit: () => Promise<AgentAuditPage>,
) {
  const base = `/namespaces/${stack.namespaceId}`;
  const current = await stack.api("GET", `${base}/agents/${agent.id}`);
  const configurationId = wireField(current, "configurationId");
  assert.ok(typeof configurationId === "string");
  const configuration = await stack.api("GET", `${base}/configurations/${configurationId}`);
  const values = wireField(configuration, "values");
  const models = wireField(values, "models");
  const providers = wireField(models, "providers");
  const openai = wireField(providers, "openai");
  assert.ok(values && typeof values === "object" && !Array.isArray(values));
  assert.ok(models && typeof models === "object" && !Array.isArray(models));
  assert.ok(providers && typeof providers === "object" && !Array.isArray(providers));
  assert.ok(openai && typeof openai === "object" && !Array.isArray(openai));
  assert.equal(wireField(openai, "api"), "openai-responses");
  const agents = wireField(values, "agents");
  const defaults = wireField(agents, "defaults");
  const selectedModels = wireField(defaults, "models");
  const selected = wireField(selectedModels, `openai/${defaultAgentModel}`);
  assert.ok(agents && typeof agents === "object" && !Array.isArray(agents));
  assert.ok(defaults && typeof defaults === "object" && !Array.isArray(defaults));
  assert.ok(selected && typeof selected === "object" && !Array.isArray(selected));
  const compatible = `compatible/${defaultAgentModel}`;

  // Change the actual Agent Configuration and deploy a revision. A synthetic
  // diagnostic event would not prove that OpenClaw propagates the trace.
  await stack.api("PATCH", `${base}/configurations/${configurationId}`, {
    expectedGeneration: wireField(configuration, "generation"),
    values: {
      ...values,
      agents: {
        ...agents,
        defaults: { ...defaults, model: compatible, models: { [compatible]: selected } },
      },
      models: {
        ...models,
        providers: {
          compatible: {
            ...openai,
            api: "openai-completions",
            apiKey: { source: "env", provider: "default", id: "OCE_MODEL_API_KEY" },
          },
        },
      },
      secrets: {},
    },
  });
  const revisionId = await deployAgent(stack, agent);
  await assertEmbeddedProtocolAttempt(stack, agent, readAudit, {
    revisionId,
    model: defaultAgentModel,
    provider: "compatible",
    path: "/v1/chat/completions",
  });

  const latest = await stack.api("GET", `${base}/configurations/${configurationId}`);
  const anthropicModel = "claude-sonnet-4-5";
  const reference = `anthropic/${anthropicModel}`;
  // The controlled provider also serves the Messages protocol. No request
  // goes to the public Anthropic endpoint during this test.
  await stack.api("PATCH", `${base}/configurations/${configurationId}`, {
    expectedGeneration: wireField(latest, "generation"),
    values: {
      ...values,
      agents: {
        ...agents,
        defaults: { ...defaults, model: reference, models: { [reference]: selected } },
      },
      models: {
        ...models,
        providers: {
          anthropic: {
            baseUrl: "https://api.openai.com",
            api: "anthropic-messages",
            apiKey: { source: "env", provider: "model", id: "ANTHROPIC_API_KEY" },
            models: [{ id: anthropicModel, name: anthropicModel }],
          },
        },
      },
      secrets: { providers: { model: { source: "env", allowlist: ["ANTHROPIC_API_KEY"] } } },
    },
  });
  const messagesRevisionId = await deployAgent(stack, agent);
  await assertEmbeddedProtocolAttempt(stack, agent, readAudit, {
    revisionId: messagesRevisionId,
    model: anthropicModel,
    provider: "anthropic",
    path: "/v1/messages",
  });
  // Capacity testing needs the ordinary Responses configuration. The Anthropic
  // runtime can also make a separate session recap request after a turn.
  const beforeRestore = await stack.api("GET", `${base}/configurations/${configurationId}`);
  await stack.api("PATCH", `${base}/configurations/${configurationId}`, {
    expectedGeneration: wireField(beforeRestore, "generation"),
    values,
  });
  return deployAgent(stack, agent);
}

async function assertEmbeddedProtocolAttempt(
  stack: SmokeStack,
  agent: SmokeAgent,
  readAudit: () => Promise<AgentAuditPage>,
  {
    revisionId,
    model,
    provider,
    path,
  }: { revisionId: string; model: string; provider: string; path: string },
) {
  const nonce = `OCE_SMOKE_${randomUUID()}`;
  const runId = await openHttpChat(stack, agent, nonce).send();
  await assertAgentTurnAudit(readAudit, {
    label: agent.label,
    revisionId,
    runtimeSource: "openclaw",
    turnId: runId,
    model,
  });
  const attempts = await waitFor(
    `the embedded ${provider} attempt for ${path}`,
    async () => {
      const turn = (await readAudit()).events
        .filter((event) => event.event === "runtime_activity")
        .filter(
          (event) =>
            event.details.agentRevisionId === revisionId &&
            "turnId" in event.details &&
            event.details.turnId === runId,
        );
      const attempt = turn.filter(
        (event) => event.action === "openclaw.runtime.model_attempt.observed",
      );
      const start = turn.filter((event) => event.action === "openclaw.runtime.model_call.started");
      return { done: attempt.length > 0 && start.length > 0, value: { attempt, start } };
    },
    minute,
  );
  assert.ok(attempts);
  assert.equal(attempts.attempt.length, 1);
  assert.equal(attempts.start.length, 1);
  assert.equal(attempts.attempt[0]!.details.modelCallId, attempts.start[0]!.details.modelCallId);
  assert.equal(attempts.attempt[0]!.details.httpStatus, 200);
  assert.equal(attempts.attempt[0]!.details.attempt, 1);
  assert.equal(attempts.attempt[0]!.details.provider, provider);
  assert.equal(attempts.attempt[0]!.details.model, model);
  assert.equal(attempts.attempt[0]!.outcome, "success");
  // A session recap can make a second provider request. Match the full native
  // request label, hashed by the independent provider, to the audited attempt.
  const providerRequests = (await modelEvents()).filter(
    (event) =>
      event.event === "request" &&
      event.caller === agent.label &&
      event.text === nonce &&
      event.attemptId === attempts.attempt[0]!.details.modelAttemptId,
  );
  assert.equal(providerRequests.length, 1);
  assert.equal(wireField(providerRequests[0], "path"), path);
  log(`${agent.label}: ${provider} ${path} request matched its turn and model call`);
}

export async function proveCodexAuditInterruptions(
  stack: SmokeStack,
  agent: SmokeAgent,
  revisionId: string,
  readAudit: () => Promise<AgentAuditPage>,
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  const rpc = (method: string, params: Record<string, unknown>) =>
    gatewayRpc(stack, gateway, method, params);

  async function start(fault: "retry" | "cancel" | "restart" | "transport") {
    const sessionKey = `agent:main:audit-${randomUUID()}`;
    const nonce = `OCE_SMOKE_${fault}-${randomUUID()}`;
    // A chat on a fresh key emits the native session-start hook.
    const admitted = await rpc("chat.send", {
      sessionKey,
      idempotencyKey: randomUUID(),
      message:
        fault === "retry" || fault === "transport"
          ? `Run the requested printf once, then reply with exactly ${nonce}.`
          : `Reply with exactly ${nonce} and no other text. Do not use tools.`,
    });
    const runId = wireField(admitted, "runId");
    assert.ok(typeof runId === "string" && runId.length > 0);
    await waitFor(
      `the ${fault} provider request`,
      async () => ({
        done: (await modelEvents()).some(
          ({ event, caller, text }) =>
            event === `audit-provider-${fault}` && caller === agent.label && text === nonce,
        ),
      }),
      minute,
    );
    const history = await rpc("chat.history", { sessionKey, limit: 10 });
    const sessionId = wireField(history, "sessionId");
    assert.ok(typeof sessionId === "string" && sessionId.length > 0);
    const events = async () =>
      (await readAudit()).events
        .filter((event) => event.event === "runtime_activity")
        .filter(
          ({ details }) =>
            details.runtimeSource === "codex" &&
            details.agentRevisionId === revisionId &&
            "sessionId" in details &&
            details.sessionId === sessionId,
        );
    return { sessionId, sessionKey, nonce, runId, events };
  }

  // Codex calls a tool, then retries a refused request with its result.
  const retried = await start("retry");
  await assertAgentTurnAudit(readAudit, {
    label: agent.label,
    revisionId,
    runtimeSource: "codex",
    sessionId: retried.sessionId,
    turnId: retried.runId,
    ...codexResponse(retried.nonce, 2),
  });
  await checkModelRetry(agent.label, retried);

  // A closed provider connection has no HTTP status. Codex must retry the
  // request, and audit must identify the failed attempt on the same turn.
  const transport = await start("transport");
  await assertAgentTurnAudit(readAudit, {
    label: agent.label,
    revisionId,
    runtimeSource: "codex",
    sessionId: transport.sessionId,
    turnId: transport.runId,
    ...codexResponse(transport.nonce, 2),
  });
  await checkModelRetry(agent.label, transport, "TRANSPORT_ERROR");

  // Match both explicit session hooks to the ID returned by chat.history.
  await rpc("sessions.delete", { key: retried.sessionKey, expectedSessionId: retried.sessionId });
  await waitFor(
    "the session lifecycle of the deleted Codex session",
    async () => {
      const actions = (await retried.events()).map(({ action }) => action);
      return {
        done:
          actions.includes("openclaw.runtime.session.started") &&
          actions.includes("openclaw.runtime.session.ended"),
        state: { actions },
      };
    },
    minute,
  );

  // Cancellation uses the active run's native RPC while the provider is still held.
  const cancel = await start("cancel");
  const aborted = await rpc("chat.abort", {
    sessionKey: cancel.sessionKey,
    runId: cancel.runId,
    userInitiated: true,
  });
  assert.equal(wireField(aborted, "aborted"), true);
  await waitFor(
    "the explicitly cancelled turn",
    async () => {
      const audit = await cancel.events();
      return {
        done:
          audit.some(
            (event) =>
              event.action === "openclaw.runtime.turn.started" &&
              event.details.turnId === cancel.runId,
          ) &&
          audit.some(
            (event) =>
              event.action === "openclaw.runtime.turn.completed" &&
              event.details.turnId === cancel.runId &&
              event.details.outcome === "cancelled",
          ),
        state: { actions: audit.map(({ action }) => action) },
      };
    },
    minute,
  );
  log(`${agent.label}: stored cancellation of the active turn`);

  const nodes = await connectedNodeIds(stack, gateway);
  assert.equal(nodes.length, 1, "expected the dedicated Codex workspace node");
  const [workspaceNodeId] = nodes;
  assert.ok(typeof workspaceNodeId === "string" && workspaceNodeId.length > 0);

  // Interrupt only the native Gateway lock-holder in this revision's test Pod.
  // Its wrapper reaps the process, then kubelet restarts the Gateway container.
  const restart = async () => {
    const ownedPod = async () =>
      (await agentPods(stack, agent.id)).find(
        ({ metadata }) => metadata.name === gateway.pod && metadata.namespace === gateway.namespace,
      );
    const container = (pod: Pod | undefined) =>
      pod?.status?.containerStatuses?.find(({ name }) => name === "gateway");
    const before = await ownedPod();
    const previous = container(before);
    assert.ok(before?.metadata.uid && previous?.containerID);
    const previousRestarts = previous.restartCount;
    assert.ok(typeof previousRestarts === "number");
    await kubectl(
      stack,
      [
        "exec",
        "-i",
        "-n",
        gateway.namespace,
        gateway.pod,
        "-c",
        "gateway",
        "--",
        "node",
        "--input-type=module",
        "-",
      ],
      {
        input: `
      import assert from "node:assert/strict";
      import { spawn } from "node:child_process";
      import { readFileSync } from "node:fs";
      const { pid } = JSON.parse(readFileSync("/home/node/.openclaw/tmp/openclaw-1000/gateway.state.lock", "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      spawn(process.execPath, ["-e", "setTimeout(() => process.kill(Number(process.argv[1]), 'SIGKILL'), 500)", String(pid)],
        { detached: true, stdio: "ignore" }).unref();
    `,
      },
    );
    await waitFor(
      "the same revision Gateway to restart",
      async () => {
        const pod = await ownedPod();
        const running = container(pod);
        return {
          done:
            pod?.metadata.uid === before.metadata.uid &&
            running?.containerID !== undefined &&
            running.containerID !== previous.containerID &&
            typeof running.restartCount === "number" &&
            running.restartCount > previousRestarts &&
            pod.status?.conditions?.some(
              ({ type, status }) => type === "Ready" && status === "True",
            ),
        };
      },
      3 * minute,
    );
  };
  const { turn: interrupted, refusedId } = await withRefusedTurnWrite(
    stack,
    revisionId,
    () => start("restart"),
    restart,
  );
  await waitForDeployment(stack, agent.id, revisionId, agent.label);
  // The Gateway must accept connections before its workspace node can reconnect.
  // A chat reads skills from that node, so wait for its live connection first.
  await waitFor(
    "the same Codex workspace node to reconnect to the restarted Gateway",
    async () => ({ done: (await connectedNodeIds(stack, gateway)).includes(workspaceNodeId) }),
    2 * minute,
  );
  await chatCodexWithAudit(stack, agent, revisionId, readAudit);
  const persisted = await waitFor(
    "the original audit ID after the failed write and the Gateway restart",
    async () => {
      const audit = await interrupted.events();
      return { done: audit.some(({ id }) => id === refusedId), value: audit };
    },
    minute,
  );
  assert.ok(persisted);
  assert.deepEqual(
    persisted
      .filter(
        (event) =>
          event.action === "openclaw.runtime.turn.started" &&
          event.details.turnId === interrupted.runId,
      )
      .map(({ id }) => id),
    [refusedId],
    "the restarted Gateway must deliver the original observation exactly once",
  );
  assert.ok(
    !persisted.some(
      (event) =>
        event.action === "openclaw.runtime.turn.completed" &&
        event.details.turnId === interrupted.runId,
    ),
    "the interrupted turn must have no completion without an observed terminal result",
  );
  log(`${agent.label}: same revision resumed writing audit records after Gateway restart`);
}

const codexWorkspaceFile = "USER.md";

function codexWorkspaceFilePath(namespaceId: string, agentId: string) {
  return `/namespaces/${namespaceId}/agents/${agentId}/workspace/files/${codexWorkspaceFile}`;
}

export async function readCodexWorkspaceFile(
  stack: Pick<SmokeStack, "api" | "namespaceId">,
  agent: Pick<SmokeAgent, "id">,
  content: string,
): Promise<"confirmed" | "unconfirmed" | "mismatch" | "malformed"> {
  let file: unknown;
  try {
    file = await stack.api("GET", codexWorkspaceFilePath(stack.namespaceId, agent.id));
  } catch (error) {
    return error instanceof MalformedSuccessfulApiReplyError ? "malformed" : "unconfirmed";
  }
  const matches =
    file != null &&
    wireField(file, "name") === codexWorkspaceFile &&
    wireField(file, "content") === content;
  return matches ? "confirmed" : "mismatch";
}

export async function checkCodexWorkspaceFile(
  stack: Pick<SmokeStack, "api" | "namespaceId">,
  agent: Pick<SmokeAgent, "id">,
  content: string,
  { write = false } = {},
) {
  // The API client can include the request path and server error in exceptions.
  // Report only the operation, including when the outcome of a write is unknown.
  if (write) {
    try {
      await stack.api("PUT", codexWorkspaceFilePath(stack.namespaceId, agent.id), { content });
    } catch {
      throw new Error("Codex workspace file write could not be confirmed");
    }
  }
  const outcome = await readCodexWorkspaceFile(stack, agent, content);
  if (outcome === "unconfirmed" || outcome === "malformed") {
    throw new Error("Codex workspace file read failed");
  }
  assert.ok(outcome === "confirmed", "Codex workspace file did not match the expected edit");
}

export async function readLogs(stack: SmokeStack, agent: SmokeAgent, source: "gateway" | "agent") {
  const { stdout } = await cli(stack, [
    "agent",
    "logs",
    agent.id,
    "--source",
    source,
    "--tail",
    "200",
  ]);
  assert.ok(
    stdout.trim().length > 0,
    `${agent.label}: occ agent logs --source ${source} was empty`,
  );
  log(
    `${agent.label}: occ agent logs --source ${source} returned ${stdout.split("\n").length} lines`,
  );
}

// Finding 2198: a stopped Gateway left its agent database lease unreleased,
// and its Pod and logs were gone before diagnostics ran. Keep the end of each
// stopping Gateway's log, which carries OpenClaw's shutdown and the agent
// database clean-close receipt.
const STOPPED_GATEWAY_LOG_LINES = 300;
const STOPPED_GATEWAY_LOG_SETTLE_MS = 15_000;

// One line naming how the stopped Gateway's shutdown ended, for green runs too.
export function stoppedGatewaySummary(output: string) {
  const receipts = [...output.matchAll(/agent database clean-close receipt: ([a-z-]+)/g)].map(
    (match) => match[1],
  );
  // OpenClaw's gateway/shutdown wording; other subsystems also log "shutdown failed".
  const shutdown =
    /shutdown (completed cleanly|failed) in \d+ms|shutdown completed in \d+ms (with warnings)/.exec(
      output,
    );
  const outcome = shutdown === null ? "not logged" : (shutdown[1] ?? `completed ${shutdown[2]}`);
  return `shutdown ${outcome}; clean-close receipts: ${
    receipts.length === 0 ? "none" : receipts.join(", ")
  }`;
}

// Follows a Gateway container's log until the container exits, keeping the last lines.
function followGatewayLog(stack: LocalSetup, pod: Pod) {
  const child = spawn(
    "kubectl",
    [
      "--kubeconfig",
      stack.kubeconfig,
      "--context",
      stack.context,
      "logs",
      "--follow",
      "--tail",
      String(STOPPED_GATEWAY_LOG_LINES),
      "-n",
      pod.metadata.namespace,
      pod.metadata.name,
      "-c",
      "gateway",
    ],
    { cwd: root, stdio: ["ignore", "pipe", "ignore"] },
  );
  let lines: string[] = [];
  let partial = "";
  child.stdout.on("data", (chunk: Buffer) => {
    const parts = (partial + chunk.toString()).split("\n");
    partial = parts.pop()!;
    lines.push(...parts);
    if (lines.length > 2 * STOPPED_GATEWAY_LOG_LINES) {
      lines = lines.slice(-STOPPED_GATEWAY_LOG_LINES);
    }
  });
  const closed = new Promise<unknown>((resolveClosed) => {
    child.once("error", resolveClosed);
    child.once("close", resolveClosed);
  });
  return {
    async finish() {
      const settle = delay(STOPPED_GATEWAY_LOG_SETTLE_MS, undefined, { ref: false });
      await Promise.race([closed, settle]);
      child.kill("SIGKILL");
      return [...lines, ...(partial === "" ? [] : [partial])]
        .slice(-STOPPED_GATEWAY_LOG_LINES)
        .join("\n");
    },
  };
}

export async function stopAgent(stack: SmokeStack, agent: SmokeAgent) {
  // A failed Pod read only loses the kept log; it must not fail the stop.
  const gateways = (await agentPods(stack, agent.id).catch(() => [])).filter(
    (pod) => pod.metadata.labels?.["openclaw.dev/workload-role"] === "gateway",
  );
  if (gateways.length === 0) {
    log(`${agent.label}: no running gateway Pod to follow through the stop`);
  }
  const followers = gateways.map((pod) => followGatewayLog(stack, pod));
  try {
    const stopped = await cliJson(stack, ["agent", "stop", agent.id]);
    assert.equal(
      wireField(stopped, "desiredRuntimeState"),
      "stopped",
      `${agent.label}: stop not accepted`,
    );
    // The active revision clears only after Compute reports shutdown; still
    // verify that no Agent workload remains after the controller reports it.
    await observeAgentStop(
      agent.label,
      async () =>
        (await stack.api(
          "GET",
          `/namespaces/${stack.namespaceId}/agents/${agent.id}`,
        )) as AgentStopState,
      () => agentPods(stack, agent.id, { includeTerminating: true }),
    );
  } finally {
    agent.stoppedGatewayLogs = await Promise.all(followers.map((follower) => follower.finish()));
    for (const output of agent.stoppedGatewayLogs) {
      log(`${agent.label}: stopped gateway ${stoppedGatewaySummary(output)}`);
    }
  }
}

export async function deployAgent(
  stack: SmokeStack,
  agent: SmokeAgent,
  timing?: ChannelProxyDeploymentTiming,
  signal?: AbortSignal,
): Promise<string> {
  return (await deployAgentRevision(stack, agent, timing, signal)).id;
}

export async function deployAgentRevision(
  stack: SmokeStack,
  agent: SmokeAgent,
  timing?: ChannelProxyDeploymentTiming,
  signal?: AbortSignal,
): Promise<SubmittedAgentRevision> {
  const measure = channelProxyDeploymentStep(timing);
  const revision = await measure("submit", async () => {
    const revision = await cliJson(stack, ["agent", "deploy", agent.id], signal);
    const id = wireField(revision, "id") as string | null | undefined;
    assert.match(id ?? "", /^rev_/, `${agent.label}: deploy returned no revision`);
    return { id: id!, createdAt: wireField(revision, "createdAt") };
  });
  const options = { ...(timing ? { context: timing.context } : {}), ...(signal ? { signal } : {}) };
  await measure("wait", () =>
    waitForDeployment(stack, agent.id, revision.id, agent.label, options),
  );
  await measure("verify", async () => {
    const current = await stack.api(
      "GET",
      `/namespaces/${stack.namespaceId}/agents/${agent.id}`,
      undefined,
      { signal },
    );
    assert.equal(
      wireField(current, "desiredRuntimeState"),
      "running",
      `${agent.label}: not running after deploy`,
    );
  });
  return revision;
}

export async function runFirstAgent(stack: SmokeStack, modelCredential: string) {
  const { stdout } = await run(
    process.execPath,
    [join(root, "scripts/first-agent.ts"), "smoke-embedded"],
    {
      env: {
        ...process.env,
        OCC_DEVELOPMENT_STATE_DIRECTORY: stack.directory,
        OCC_SERVICE_KEY_FILE: stack.keyPath,
        OCC_URL: stack.origin,
        OPENCLAW_FIRST_AGENT_MODEL: defaultAgentModel,
        OPENAI_API_KEY: modelCredential,
      },
      timeout: 15 * minute,
      label: "first-agent",
    },
  );
  const field = (name: string) => new RegExp(`^${name}: (\\S+)$`, "m").exec(stdout)?.[1];
  const agent = { label: "embedded", id: field("Agent ID")! };
  const revisionId = field("Revision")!;
  const nonce = field("Model response verified");
  assert.match(agent.id ?? "", /^agt_/, "first-agent printed no Agent ID");
  stack.agents.push(agent);
  assert.match(nonce ?? "", /^FIRST_AGENT_/, "first-agent printed no verified nonce");
  // first-agent waited for this exact revision; recheck it independently.
  await waitForDeployment(stack, agent.id, revisionId, agent.label);
  const transport = await assertModelAnswered(nonce!, agent.label);
  log(`embedded: first-agent model check answered over ${transport}`);
  return { agent, revisionId };
}

// The dedicated Codex Agent follows the console's API path: a Namespace Secret
// for the model key, an exact operate grant for the Agent's service principal,
// transport credentials, then deployment.
interface ReaderAddress {
  peer: { address: string };
}

interface NetworkProxy {
  enabled: boolean;
  mode: "limited";
  allowLocalBinding: boolean;
  domains: Record<string, "allow">;
}

interface CodexValues {
  plugins: {
    entries: {
      codex: { config: { appServer: { mode: string; networkProxy?: NetworkProxy } } };
    };
  };
}

export interface CodexAdmission {
  agent: SmokeAgent;
  revisionId: string;
  configurationId: string;
  values: CodexValues;
}

export async function createCodexAgent(
  stack: SmokeStack,
  reader: ReaderAddress | undefined,
  label: string,
  modelCredential: string,
): Promise<CodexAdmission> {
  const base = `/namespaces/${stack.namespaceId}`;
  const configurationValues: unknown = createHarnessConfiguration("codex", defaultAgentModel);
  const values = configurationValues as CodexValues;
  if (reader) {
    values.plugins.entries.codex.config.appServer.networkProxy = {
      enabled: true,
      mode: "limited",
      allowLocalBinding: false,
      domains: { [reader.peer.address]: "allow" },
    };
  }
  const [secret, configuration, role] = await Promise.all([
    stack.api("POST", `${base}/secrets`, {
      name: `smoke-codex-${randomUUID()}`,
      value: modelCredential,
    }),
    stack.api("POST", `${base}/configurations`, {
      kind: "agent",
      values,
    }),
    stack.api("POST", `${base}/iam/roles`, {
      name: `Smoke ${label} Secret operate`,
      permissions: [{ action: "operate", resourceKind: "secret" }],
    }),
  ]);
  const configurationId = wireField(configuration, "id") as string;
  const created = await stack.api("POST", `${base}/agents`, {
    name: `smoke-${label}`,
    configurationId,
    executionMode: "dedicated",
    harnessAuth: { method: "api_key", source: wireField(secret, "ref") },
  });
  const agentId = wireField(created, "id") as string;
  await Promise.all([
    stack.api("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: wireField(created, "servicePrincipalId"),
      roleId: wireField(role, "id"),
      resourceKind: "secret",
      resourceId: wireField(secret, "id"),
    }),
    stack.api("GET", `${base}/agents/${agentId}/runtime-credentials`).then(async (credentials) => {
      if (!wireField(credentials, "transportConfigured")) {
        await stack.api("POST", `${base}/agents/${agentId}/runtime-credentials`, {});
      }
    }),
  ]);
  const agent = { label, id: agentId };
  stack.agents.push(agent);
  const revisionId = await deployAgent(stack, agent);
  return { agent, revisionId, configurationId, values };
}
