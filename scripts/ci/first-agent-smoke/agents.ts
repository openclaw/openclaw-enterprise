import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { defaultAgentModel } from "../../../apps/controller/src/console/agents/starter-model.mts";
import type { AgentAuditPage, AuditContentKind } from "../../../packages/contracts/src/index.ts";
import { createHarnessConfiguration } from "../../../tests/helpers/harness-configuration.ts";
import { mountsGatewayRevision } from "../../first-agent-model.ts";
import { record } from "../records.ts";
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
  kubectl,
  MalformedSuccessfulApiReplyError,
  modelEvents,
  podList,
  signInConsole,
  wireField,
  withDelayedToolAudit,
  delayedArgumentDisposition,
  type KubernetesAccess,
  type LocalSetup,
  type SmokeStack,
  type Pod,
  type SmokeAgent,
} from "./setup.ts";

async function assertModelAnswered(nonce: string, label: string) {
  const events = await modelEvents();
  const requests = events.filter(
    ({ event, text, caller }) => event === "request" && text === nonce && caller === label,
  );
  assert.ok(requests.length >= 1, `${label}: the provider missed the request for ${nonce}`);
  const answered = events.find(
    ({ event, status, text, caller }) =>
      event === "turn-answered" && status === 200 && text === nonce && caller === label,
  );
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

interface DeploymentSignals {
  signal?: AbortSignal | undefined;
  stopPolling?: AbortSignal | undefined;
}

// A deployment must settle at succeeded with its revision active; a failed
// status fails the smoke at once. Serving is proven separately by a model turn.
export async function waitForDeployment(
  stack: Pick<SmokeStack, "namespaceId" | "api">,
  agentId: string,
  revisionId: string | undefined,
  label: string,
  options: Parameters<typeof waitFor>[3] &
    DeploymentSignals & {
      context?: ChannelProxyDeployment | undefined;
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
        options.stopPolling?.aborted ||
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
      // A peer failure stops the next poll. Keep submitted writes and current reads
      // on their existing deadlines, including the client's default GET timeout.
      options.stopPolling?.throwIfAborted();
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

function runningContainer(pod: Pod, role: "agent" | "gateway") {
  const statuses = pod.status?.containerStatuses;
  const matches = Array.isArray(statuses) ? statuses.filter((c) => c?.name === role) : [];
  const container = matches.length === 1 ? matches[0] : undefined;
  return container?.restartCount === 0 &&
    container.lastState?.terminated == null &&
    container.state?.waiting == null &&
    container.state?.terminated == null &&
    container.state?.running
    ? container
    : undefined;
}

function logGatewayPodIntervals(pod: Pod, context: GatewayTimingContext) {
  const created = kubernetesTimestamp(pod.metadata.creationTimestamp);
  const scheduled = podConditionTimestamp(pod, "PodScheduled");
  const gateway = runningContainer(pod, "gateway");
  const started = kubernetesTimestamp(gateway?.state?.running?.startedAt);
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
  sample: { stack: Pick<KubernetesAccess, "context" | "kubeconfig">; deadline: number },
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

export async function sampleGatewayEndpoints(
  stack: Pick<KubernetesAccess, "context" | "kubeconfig">,
  namespace: string,
  agentId: string,
) {
  try {
    const service = `gateway-${idHash(agentId)}`;
    if (!validTimingTarget(namespace, service)) {
      return "state=unknown";
    }
    const label = "kubernetes.io/service-name";
    // Read the API list directly so kubectl cannot flatten away pagination metadata.
    const path = `/apis/discovery.k8s.io/v1/namespaces/${namespace}/endpointslices`;
    const selector = encodeURIComponent(`${label}=${service}`);
    const output = await gatewayTimingOutput(
      { stack, deadline: performance.now() + gatewayTimingBudgetMs },
      ["get", "--raw", `${path}?labelSelector=${selector}`],
      64 * 1024,
    );
    if (!output) {
      return "state=unknown";
    }
    const list = record(JSON.parse(output));
    const metadata = record(list.metadata);
    assert.equal(list.apiVersion, "discovery.k8s.io/v1");
    assert.equal(list.kind, "EndpointSliceList");
    assert.ok(metadata.continue === undefined || metadata.continue === "");
    assert.ok(metadata.remainingItemCount === undefined || metadata.remainingItemCount === 0);
    assert.ok(Array.isArray(list.items));
    const names = new Set<string>();
    let endpoints = 0;
    let readyNonTerminating = 0;
    let readyUnset = 0;
    let terminating = 0;
    let terminatingUnset = 0;
    for (const item of list.items) {
      const slice = record(item);
      assert.ok(slice.kind === undefined || slice.kind === "EndpointSlice");
      assert.ok(slice.apiVersion === undefined || slice.apiVersion === list.apiVersion);
      const meta = record(slice.metadata);
      assert.equal(meta.namespace, namespace);
      assert.equal(record(meta.labels)[label], service);
      assert.ok(typeof meta.name === "string" && validTimingTarget(namespace, meta.name));
      assert.ok(!names.has(meta.name));
      names.add(meta.name);
      assert.ok(slice.addressType === "IPv4" || slice.addressType === "IPv6");
      const family: 4 | 6 = slice.addressType === "IPv4" ? 4 : 6;
      // Kubernetes can serialize an empty slice's endpoints as null.
      const entries = slice.endpoints === null ? [] : slice.endpoints;
      assert.ok(Array.isArray(entries));
      for (const entry of entries) {
        const endpoint = record(entry);
        const addresses = endpoint.addresses;
        assert.ok(Array.isArray(addresses) && addresses.length > 0);
        assert.ok(
          addresses.every((address) => typeof address === "string" && isIP(address) === family),
        );
        const { ready, terminating: ending } = record(
          endpoint.conditions === undefined ? {} : endpoint.conditions,
        );
        assert.ok(ready == null || typeof ready === "boolean");
        assert.ok(ending == null || typeof ending === "boolean");
        endpoints++;
        // Keep the unset counts visible even when applying the discovery/v1 defaults.
        readyNonTerminating += Number(ready !== false && ending !== true);
        readyUnset += Number(ready == null);
        terminating += Number(ending === true);
        terminatingUnset += Number(ending == null);
      }
    }
    return (
      `state=listed slices=${names.size} endpoints=${endpoints} ` +
      `readyNonTerminating=${readyNonTerminating} readyUnset=${readyUnset} ` +
      `terminating=${terminating} terminatingUnset=${terminatingUnset}`
    );
  } catch {
    // Never report partial counts, Kubernetes objects or parser errors.
    return "state=unknown";
  }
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

function validWorkerDuration(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 60 * minute
  );
}

function workerPassTimings(record: object) {
  const duration = (field: string) => {
    const value = wireField(record, field);
    return validWorkerDuration(value) ? value : undefined;
  };
  const prepare = duration("channelPrepareMs");
  const wait = wireField(record, "channelWaitInstalledMs");
  const preparation =
    prepare !== undefined && (wait === undefined || (validWorkerDuration(wait) && wait <= prepare))
      ? { prepare, wait }
      : undefined;
  return {
    removal: duration("predecessorGatewayRemovalMs"),
    stop: duration("predecessorHarnessStopMs"),
    retirement: duration("predecessorChannelRetireMs"),
    preparation,
    yielded: wireField(record, "code") === "PREDECESSOR_STOP_YIELDED",
  };
}

// The longest Harness stop and channel preparation can come from different passes.
// Keep the nested wait with its preparation. Never print log text.
async function logWorkerTimings(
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
  let longestStop: number | undefined;
  let longestRemoval: ReturnType<typeof workerPassTimings> | undefined;
  let longestRetirement: ReturnType<typeof workerPassTimings> | undefined;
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
    const pass = workerPassTimings(record);
    if (pass.stop !== undefined) {
      longestStop = Math.max(longestStop ?? 0, pass.stop);
    }
    if (pass.preparation && (!slowest || pass.preparation.prepare > slowest.prepare)) {
      slowest = pass.preparation;
    }
    if (pass.removal !== undefined && pass.removal > (longestRemoval?.removal ?? -1)) {
      longestRemoval = pass;
    }
    if (pass.retirement !== undefined && pass.retirement > (longestRetirement?.retirement ?? -1)) {
      longestRetirement = pass;
    }
  }
  if (slowest && performance.now() < sample.deadline) {
    logPodTiming(context, "longest sampled Worker channel preparation", [
      ["channelPrepareMs", slowest.prepare],
      ["channelWaitInstalledMs", slowest.wait],
    ]);
  }
  if (longestStop !== undefined && performance.now() < sample.deadline) {
    logPodTiming(context, "longest sampled Worker predecessor Harness stop", [
      ["predecessorHarnessStopMs", longestStop],
    ]);
  }
  // A yielded stop and its retry are separate passes. Report each selected pass only once.
  for (const pass of new Set([longestRemoval, longestRetirement])) {
    if (!pass || performance.now() >= sample.deadline) {
      continue;
    }
    const reasons = [];
    if (pass === longestRemoval) {
      reasons.push("Gateway removal");
    }
    if (pass === longestRetirement) {
      reasons.push("channel retirement");
    }
    const label = `Worker pass with longest sampled predecessor ${reasons.join(" and ")}`;
    logPodTiming(context, pass.yielded ? `${label} (stop yielded)` : label, [
      ["predecessorGatewayRemovalMs", pass.removal],
      ["predecessorHarnessStopMs", pass.stop],
      ["predecessorChannelRetireMs", pass.retirement],
      ["channelPrepareMs", pass.preparation?.prepare],
      ["channelWaitInstalledMs", pass.preparation?.wait],
    ]);
  }
}

async function readContainerLog(
  sample: GatewayTimingSample,
  pod: Pod,
  role: "agent" | "gateway",
  revisionCreated: number,
) {
  const { name, namespace, labels, deletionTimestamp, uid } = pod.metadata;
  const status = runningContainer(pod, role);
  const container = status?.containerID;
  const startedAt = status?.state?.running?.startedAt;
  const started = kubernetesTimestamp(startedAt);
  // For the Gateway, also bind the latest Ready transition to an unchanged Pod snapshot.
  const version = wireField(pod.metadata, "resourceVersion");
  if (
    !validTimingTarget(namespace, name) ||
    deletionTimestamp != null ||
    !labels ||
    typeof uid !== "string" ||
    !uid.trim() ||
    typeof container !== "string" ||
    !container.trim() ||
    pod.status?.phase !== "Running" ||
    (role === "gateway" &&
      (status?.ready !== true || typeof version !== "string" || !version.trim())) ||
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
      role,
      "--timestamps",
      // The Gateway marker is near the beginning. Keep the byte cap on both reads.
      ...(role === "agent" ? ["--tail=64"] : []),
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
    'jsonpath={.metadata.name}{"\\t"}{.metadata.namespace}{"\\t"}{.metadata.uid}{"\\t"}{.metadata.deletionTimestamp}' +
      '{"\\t"}{.metadata.labels.openclaw\\.dev/agent}{"\\t"}{.metadata.labels.openclaw\\.dev/revision}{"\\t"}{.metadata.labels.openclaw\\.dev/workload-role}{"\\t"}{.status.phase}' +
      (role === "gateway" ? '{"\\t"}{.metadata.resourceVersion}' : "") +
      `{range .status.containerStatuses[?(@.name=="${role}")]}{"\\t"}{.containerID}{"\\t"}{.restartCount}{"\\t"}{.state.running.startedAt}{end}`,
  );
  const expected = [
    name,
    namespace,
    uid,
    "",
    labels["openclaw.dev/agent"],
    labels["openclaw.dev/revision"],
    role,
    "Running",
    ...(role === "gateway" ? [version] : []),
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
  return { output, started };
}

async function logNodeConnection(sample: GatewayTimingSample, pod: Pod, revisionCreated: number) {
  const result = await readContainerLog(sample, pod, "agent", revisionCreated);
  if (!result) {
    return;
  }
  const timing = nodeConnectionIntervals(result.output, result.started, revisionCreated);
  if (!timing || performance.now() >= sample.deadline) {
    return;
  }
  logPodTiming("channel-proxy-move-deploy-a", "sampled file node connection", [
    ["revisionToEarliestSampledHelloMs", timing.helloMs],
    ["lastSampled503ToHelloMs", timing.since503Ms],
  ]);
}

function logOffsetNs(timestamp: string, origin: number) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/u.exec(timestamp);
  if (!match) {
    return undefined;
  }
  const second = kubernetesTimestamp(`${match[1]}Z`);
  if (second === undefined) {
    return undefined;
  }
  // Nanosecond offsets within the one-hour sample fit exactly in a JS number.
  const ns = (second - origin) * 1_000_000 + Number((match[2] ?? "").padEnd(9, "0"));
  return podInterval(0, ns / 1_000_000) === undefined ? undefined : ns;
}

function nodeConnectionIntervals(output: string, started: number, revisionCreated: number) {
  let hello: number | undefined;
  const refusals: number[] = [];
  for (const line of output.split("\n").slice(0, -1)) {
    const match =
      /^(\S+) node host gateway (connected: |connect failed: gateway rejected websocket upgrade \(HTTP 503\)(?::|$))/u.exec(
        line,
      );
    if (!match) {
      continue;
    }
    const ns = logOffsetNs(match[1]!, revisionCreated);
    if (ns === undefined || ns < (started - revisionCreated) * 1_000_000) {
      continue;
    }
    if (match[2] === "connected: ") {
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

async function logGatewayStartup(sample: GatewayTimingSample, pod: Pod, revisionCreated: number) {
  const ready = podConditionTimestamp(pod, "Ready");
  const created = kubernetesTimestamp(pod.metadata.creationTimestamp);
  if (
    ready === undefined ||
    created === undefined ||
    created < Math.floor(revisionCreated / 1000) * 1000
  ) {
    return;
  }
  const result = await readContainerLog(sample, pod, "gateway", revisionCreated);
  if (!result) {
    return;
  }
  const { output, started } = result;
  const total = podInterval(started, ready);
  // A native respawn can reuse the container.
  if (
    total === undefined ||
    started < created ||
    !output.endsWith("\n") ||
    output.includes("gateway-respawn")
  ) {
    return;
  }
  const markers = output.split("\n").filter((line) => line.includes("native-spawn"));
  // Match the wrapper's exact JSON line, including both copies of its elapsed
  // time. The log timestamp locates the marker relative to the container start.
  const marker =
    markers.length === 1 &&
    /^(\S+) \{"event":"runtime\.startup_phase","container":"gateway","phase":"native-spawn","outcome":"ok","ms":(0|[1-9]\d*),"sinceStartMs":\2\}$/u.exec(
      markers[0]!,
    );
  if (!marker) {
    return;
  }
  const ns = logOffsetNs(marker[1]!, started);
  const wrapperMs = Number(marker[2]);
  if (
    ns === undefined ||
    ns > total * 1_000_000 ||
    ns < (revisionCreated - started) * 1_000_000 ||
    wrapperMs * 1_000_000 > ns ||
    performance.now() >= sample.deadline
  ) {
    return;
  }
  const before = Math.floor(ns / 1_000_000);
  logPodTiming("channel-proxy-move-deploy-a", "sampled gateway startup", [
    ["gatewayStartToSpawnMarkerMs", before],
    ["spawnMarkerToLatestPodReadyMs", total - before],
    ["gatewayWrapperToSpawnMarkerMs", wrapperMs],
  ]);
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
    if (
      context === "channel-proxy-initial-deploy-a" ||
      context === "channel-proxy-move-deploy-a" ||
      context === "channel-proxy-clear-deploy-a"
    ) {
      await logWorkerTimings(sample, context, agentId, revisionId);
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
          revisionCreated !== undefined
        ) {
          if (harness) {
            await logNodeConnection(sample, harness, revisionCreated);
          }
          await logGatewayStartup(sample, gateway, revisionCreated);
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
  const readAudit = async (
    signal?: AbortSignal,
    cursor?: string,
    projectionVersion?: 6,
  ): Promise<AgentAuditPage> => {
    const projection = projectionVersion ? "&projectionVersion=6" : "";
    if (cursor !== undefined) {
      return (await api(
        "GET",
        `${path}?cursor=${encodeURIComponent(cursor)}${projection}`,
        undefined,
        {
          signal,
        },
      )) as AgentAuditPage;
    }
    const first = (await api("GET", `${path}?limit=100${projection}`, undefined, {
      signal,
    })) as AgentAuditPage;
    const events = [...first.events];
    let nextCursor = first.nextCursor;
    for (let pageIndex = 1; nextCursor && pageIndex < 5; pageIndex += 1) {
      const next = (await api(
        "GET",
        `${path}?cursor=${encodeURIComponent(nextCursor)}${projection}`,
        undefined,
        { signal },
      )) as AgentAuditPage;
      events.push(...next.events);
      if (next.nextCursor === nextCursor) {
        break;
      }
      nextCursor = next.nextCursor;
    }
    return { ...first, events, nextCursor };
  };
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
  return {
    readAudit,
    readMessage,
    grantContent: () => grant("read_audit_content"),
    readContent: (id: string, ref: string) => api("GET", `${path}/${id}/content/${ref}`),
    // Only the disposable CI installation opts in, after proving the default behavior.
    async withCapture<T>(run: () => Promise<T>) {
      const policyPath = "/installation/audit-capture-policy";
      const previous = wireField(await administrator("GET", policyPath), "policy");
      assert.equal(wireField(previous, "enabled"), false);
      try {
        await administrator("PUT", policyPath, {
          enabled: true,
          allowNamespaceOverride: false,
          allowAuditDeletion: false,
          contentRetentionDays: 1,
          maxItemBytes: 65536,
          capacityBytes: 64 * 1024 * 1024,
        });
        return await run();
      } finally {
        await administrator("PUT", policyPath, previous);
      }
    },
  };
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
  return { admitted: events.admitted.id, completed: events.completed.id };
}

async function assertRetainedChat(
  reader: AuditReader,
  ids: Awaited<ReturnType<typeof assertHttpChatAudit>>,
  inputs: string[],
  reply: string,
) {
  const page = await reader.readAudit(undefined, undefined, 6);
  assert.equal(page.projectionVersion, 6);
  assert.ok(!JSON.stringify(page.events).includes(reply), "HTTP audit metadata exposed chat text");
  async function content(id: string, kind: "message_output" | "http_message_list") {
    const event = page.events.find((entry) => entry.id === id);
    assert.ok(event && "content" in event, `missing saved HTTP event for ${kind}`);
    assert.equal(wireField(event, "provenance"), "occ_http_relay");
    assert.ok(event.content);
    const descriptors = event.content.filter((item) => item.kind === kind);
    assert.equal(descriptors.length, 1, `missing or duplicate ${kind}`);
    const descriptor = descriptors[0];
    assert.ok(descriptor?.status === "captured", `did not capture ${kind}`);
    const saved = await reader.readContent(id, descriptor.ref);
    const body = wireField(saved, "content");
    assert.ok(typeof body === "string", `missing protected ${kind}`);
    return body;
  }
  const messages: unknown = JSON.parse(await content(ids.admitted, "http_message_list"));
  assert.ok(
    Array.isArray(messages) && messages.length === inputs.length,
    "wrong saved message count",
  );
  for (const [i, input] of inputs.entries()) {
    assert.equal(wireField(messages[i], "role"), "user");
    assert.ok(wireField(messages[i], "content") === input, "saved HTTP prompt differs");
  }
  assert.ok((await content(ids.completed, "message_output")) === reply, "saved HTTP reply differs");
}

async function assertSavedRuntime(
  reader: AuditReader,
  revisionId: string,
  turnId: string,
  expected: readonly [kind: AuditContentKind, marker: string, eventIdOrAction: string][],
  toolCallId?: string,
) {
  const selects = (event: { id: string; action: string }, key: string) =>
    event.id === key || event.action === key;
  const events = await waitFor(
    "runtime content descriptors for one turn",
    async () => {
      const page = await reader.readAudit(undefined, undefined, 6);
      const records = page.events
        .filter((e) => e.event === "agent_activity")
        .filter(
          (e) =>
            e.details.agentRevisionId === revisionId &&
            e.details.turnId === turnId &&
            (!toolCallId || e.details.toolCallId === toolCallId),
        );
      const state = records.map((e) => ({
        action: e.action,
        source: e.source,
        items: e.content.map(({ kind, status }) => ({ kind, status })),
      }));
      return {
        done: expected.every(([kind, , key]) =>
          records.some(
            (e) => selects(e, key) && e.content.some((d) => d.kind === kind && "ref" in d && d.ref),
          ),
        ),
        value: records,
        state,
      };
    },
    minute,
  );
  assert.ok(events);
  const metadata = JSON.stringify(events);
  for (const [kind, marker, key] of expected) {
    assert.ok(!metadata.includes(marker), `private ${kind} appeared in runtime audit metadata`);
    let matched = false;
    for (const event of events.filter((e) => selects(e, key))) {
      for (const item of event.content) {
        if (item.kind !== kind || !("ref" in item) || !item.ref) {
          continue;
        }
        if (kind === "model_request" || kind === "model_response") {
          assert.equal(event.details.observationUnit, "turn");
          assert.equal(event.details.attemptId, undefined, "a turn hook invented a model attempt");
        }
        if (kind === "tool_result") {
          assert.equal(event.details.provenance, "after_tool_call_hook");
          assert.equal(
            event.details.attemptId,
            undefined,
            "a call-only hook invented a tool attempt",
          );
        }
        const saved = await reader.readContent(event.id, item.ref);
        assert.deepEqual(wireField(saved, "descriptor"), item);
        const value = wireField(saved, "content");
        if (typeof value === "string" && value.includes(marker)) {
          matched = true;
        }
      }
    }
    assert.ok(matched, `none of the saved ${kind} items contained the expected test value`);
  }
  return events;
}

async function assertSavedModelTurn(
  reader: AuditReader,
  revisionId: string,
  turnId: string,
  nonce: string,
) {
  await assertSavedRuntime(reader, revisionId, turnId, [
    ["model_request", nonce, "agent.model_input.observed"],
    ["model_response", nonce, "agent.model_response.observed"],
  ]);
}
export async function assertAgentTurnAudit(
  readAudit: () => Promise<AgentAuditPage>,
  {
    label,
    revisionId,
    runtimeSource,
    sessionId,
    turnId,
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
    expected: "admitted-success" | "admitted-failure" | "admission-refused" | "async-success";
    requireArgumentLink?: boolean;
  },
) {
  const events = await waitFor(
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
          const ran = events.some(
            (event) =>
              (event.action === "openclaw.runtime.tool_attempt.started" ||
                event.action === "openclaw.runtime.tool_attempt.completed") &&
              event.details.sessionId === sessionId &&
              event.details.turnId === turnId &&
              event.details.toolCallId === toolCallId,
          );
          return (
            admitted === undefined &&
            !ran &&
            events.some(
              (event) =>
                event.action === "openclaw.runtime.policy.decided" &&
                event.outcome === "denied" &&
                event.details.policy === "gateway_tool_audit" &&
                event.details.decision === "deny" &&
                event.details.sessionId === sessionId &&
                event.details.turnId === turnId &&
                event.details.toolCallId === toolCallId,
            )
          );
        }
        const observed = events.filter(
          (event) =>
            (event.action === "openclaw.runtime.tool_attempt.started" ||
              event.action === "openclaw.runtime.tool_attempt.completed") &&
            event.details.observedBy === "runtime" &&
            event.details.sessionId === sessionId &&
            event.details.turnId === turnId &&
            event.details.toolCallId === toolCallId &&
            event.details.toolName === toolName,
        );
        const starts = observed.filter(
          (event) => event.action === "openclaw.runtime.tool_attempt.started",
        );
        const completions = observed.filter(
          (event) => event.action === "openclaw.runtime.tool_attempt.completed",
        );
        if (expected === "async-success") {
          assert.equal(admitted, undefined, "async tool delivery must not claim central admission");
        }
        assert.ok(
          starts.length <= 1 && completions.length <= 1,
          "expected one observed native attempt and its completion",
        );
        const attempt = expected === "async-success" ? starts[0] : admitted;
        if (
          attempt?.action !== "openclaw.runtime.tool_attempt.admitted" &&
          attempt?.action !== "openclaw.runtime.tool_attempt.started"
        ) {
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
        // Some runtimes report only completion. Any observed start must
        // identify the same attempt as the receipt and the result.
        const attemptId = attempt.details.attemptId;
        const completed = completions[0];
        return (
          Boolean(attemptId) &&
          starts.every((event) => event.details.attemptId === attemptId) &&
          completed?.details.attemptId === attemptId &&
          completed?.details.outcome === (expected === "admitted-failure" ? "failed" : "succeeded")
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
  assert.ok(events, "expected tool audit events after the request");
  return events;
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
  reader: AuditReader,
  scenarios: readonly (
    "admitted-success" | "admitted-failure" | "admission-refused" | "async-success"
  )[],
  capture = false,
) {
  const { readAudit, readMessage } = reader;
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
  for (const scenario of scenarios) {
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
      let reply;
      if (scenario === "admission-refused") {
        reply = await withDelayedToolAudit(stack, revisionId, "tool_attempt.admitted", send);
      } else if (scenario === "async-success") {
        reply = await withDelayedToolAudit(stack, revisionId, "tool_call.requested", send);
      } else {
        reply = await send();
      }
      assert.ok(
        wireField(reply, "content") !== "AUDIT_READ_TOOL_MISSING",
        "embedded: model did not receive the read tool on this revision",
      );
      const expectedReply = {
        "admitted-success": marker,
        "async-success": marker,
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
      const visible = JSON.stringify(events);
      for (const privateValue of [nonce, file, marker]) {
        assert.ok(
          !visible.includes(privateValue),
          "file-tool audit disclosed private turn content",
        );
      }
      if (scenario === "admission-refused") {
        continue;
      }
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
      if (capture && scenario !== "admitted-failure") {
        assert.ok(link.action === "openclaw.runtime.tool_content.linked" && link.details.turnId);
        const request = events.find(
          (e) =>
            e.action === "openclaw.runtime.tool_call.requested" &&
            e.details.toolCallId === link.details.toolCallId,
        );
        const result = events.find(
          (e) =>
            e.action === "openclaw.runtime.tool_attempt.completed" &&
            e.details.toolCallId === link.details.toolCallId,
        );
        assert.ok(request && result);
        const disposition =
          scenario === "async-success"
            ? await delayedArgumentDisposition(stack, request.id)
            : "saved";
        assert.ok(disposition === "saved" || disposition === "reported");
        const expected: [AuditContentKind, string, string][] = [
          ["tool_result", marker, "agent.tool_call.result_observed"],
        ];
        if (disposition === "saved") {
          expected.push(["tool_arguments", file, request.id]);
        }
        await assertSavedRuntime(
          reader,
          revisionId,
          link.details.turnId,
          expected,
          link.details.toolCallId,
        );
        log(
          disposition === "saved"
            ? `${agent.label}: saved tool arguments and result matched the ${scenario} read`
            : `${agent.label}: recovered tool metadata and result, with a gap naming the affected request`,
        );
      }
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
    } finally {
      if (scenario !== "admitted-failure") {
        await fixture(true);
      }
    }
  }
  log(`Verified file tool scenarios for ${agent.label} (${scenarios.join(", ")}).`);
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

function codexResponse(nonce: string) {
  const hash = createHash("sha256")
    .update(`openclaw:codex:response-id:v1\0resp_${nonce}`)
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
  reader: AuditReader,
  context?: "codex-after-stop",
) {
  const revisionId = typeof revision === "string" ? revision : revision.id;
  const previousIds = new Set((await reader.readAudit()).events.map(({ id }) => id));
  const nonce = await chatTurn(stack, agent, revision, context);
  const turn = await assertAgentTurnAudit(reader.readAudit, {
    label: agent.label,
    revisionId,
    runtimeSource: "codex",
    ...codexResponse(nonce),
    previousIds,
  });
  await assertSavedModelTurn(reader, revisionId, turn.details.turnId, nonce);
  log(`${agent.label}: saved model turn input and answer matched`);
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
    assert.ok(typeof value === "string" && value.length > 0, "missing saved message ID");
    return value;
  }
  const first = id(users[0]);
  const second = id(users[1]);
  assert.notEqual(first, second);
  const afterSecond = messages.slice(messages.indexOf(users[1]) + 1);
  return {
    first,
    second,
    secondReplyId() {
      const replies = afterSecond.filter((message) => wireField(message, "role") === "assistant");
      assert.equal(replies.length, 1, "expected one saved assistant reply after the second input");
      return id(replies[0]);
    },
  };
}

function openHttpChat(stack: KubernetesAccess & Pick<LocalSetup, "api">, agent: SmokeAgent) {
  const signal = stack.commandOptions?.signal;
  const user = `audit-http-${randomUUID()}`;

  function nextPrompt() {
    const nonce = `OCE_SMOKE_${randomUUID()}`;
    return {
      nonce,
      text: `Reply with exactly this nonce and no other text: ${nonce}`,
    };
  }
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
  async function respond(
    prefixInputs: readonly string[] = [],
    prompt: { readonly nonce: string; readonly text: string } = nextPrompt(),
  ) {
    const { nonce, text } = prompt;
    const response = await post([...prefixInputs, text], 200);
    const requestId = wireField(response, "requestId");
    assert.ok(typeof requestId === "string" && requestId.length > 0);
    const result = wireField(response, "body");
    const choices = wireField(result, "choices");
    assert.ok(Array.isArray(choices) && choices.length === 1);
    const reply = wireField(choices[0], "message");
    assertAssistantReply(reply, nonce, agent.label);
    const turnId = wireField(result, "id");
    assert.ok(typeof turnId === "string" && turnId.length > 0);
    const output = wireField(reply, "content");
    assert.ok(typeof output === "string");
    return { turnId, requestId, nonce, text, output };
  }
  async function respondStream(prefixInputs: readonly string[] = []) {
    const { nonce, text } = nextPrompt();
    const response = await post([...prefixInputs, text], 200, true);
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
    return { requestId, turnId, nonce, text };
  }
  return { respond, respondStream };
}

async function httpMessageIds(stack: KubernetesAccess, gateway: GatewayPod, sessionId: string) {
  const session = await gatewayRpc(stack, gateway, "sessions.resolve", { sessionId });
  assert.equal(wireField(session, "ok"), true);
  const sessionKey = wireField(session, "key");
  assert.ok(typeof sessionKey === "string" && sessionKey.length > 0);
  return savedUserMessageIds(stack, gateway, sessionKey, sessionId);
}

export async function checkHttpTurnAudit(
  stack: KubernetesAccess & Pick<LocalSetup, "api" | "state">,
  agent: SmokeAgent,
  revisionId: string,
  reader: AuditReader,
  runtime: SmokeRuntime,
  options: { capture?: boolean } = {},
) {
  const gateway = await readyGateway(stack, agent.id, revisionId);
  const chat = openHttpChat(stack, agent);
  async function readTurn(nonce: string, turnId: string) {
    if (runtime !== "dedicated-openclaw") {
      await assertModelAnswered(nonce, agent.label);
    }
    return assertAgentTurnAudit(reader.readAudit, {
      label: agent.label,
      revisionId,
      runtimeSource: runtime === "codex" ? "codex" : "openclaw",
      turnId,
      ...(runtime === "codex" ? codexResponse(nonce) : {}),
      ...(runtime === "embedded-openclaw" ? { model: defaultAgentModel } : {}),
    });
  }

  // Send the same prompt twice to prove one session creates two distinct turns and message links.
  const firstTurn = await chat.respond();
  const first = await readTurn(firstTurn.nonce, firstTurn.turnId);
  const sessionId = first.details.sessionId;
  await assertHttpChatAudit(reader, { ...firstTurn, revisionId, messageCount: 1 });

  const secondTurn = await chat.respond([], firstTurn);
  const second = await readTurn(secondTurn.nonce, secondTurn.turnId);
  assert.notEqual(first.details.turnId, second.details.turnId);
  assert.equal(second.details.sessionId, sessionId);
  const ids = await httpMessageIds(stack, gateway, sessionId);
  await assertAgentAuditMessage(reader, first, { messageId: ids.first, text: firstTurn.text });
  await assertAgentAuditMessage(reader, second, { messageId: ids.second, text: secondTurn.text });
  const saved = await assertHttpChatAudit(reader, { ...secondTurn, revisionId, messageCount: 1 });
  log(`${agent.label}: OCC HTTP turn events matched the saved user messages`);

  const prefix = runtime === "codex" ? [] : ["An earlier user message."];
  const streamed = await chat.respondStream(prefix);
  if (runtime === "codex") {
    const turn = await readTurn(streamed.nonce, streamed.turnId);
    assert.equal(turn.details.sessionId, sessionId);
  } else {
    // An HTTP turn can have a reply even when it has no single original user message.
    const combined = await readTurn(streamed.nonce, streamed.turnId);
    assert.equal(combined.details.messageId, undefined);
    assert.equal(combined.details.messageLink, "unknown");
    await assert.rejects(reader.readMessage(combined.id), /HTTP 404$/);
  }

  const savedStream = await assertHttpChatAudit(reader, {
    ...streamed,
    revisionId,
    messageCount: prefix.length + 1,
  });

  // The old message route follows the live session. Saved audit content has independent retention.
  const session = await gatewayRpc(stack, gateway, "sessions.resolve", { sessionId });
  const key = wireField(session, "key");
  assert.ok(typeof key === "string" && key.length > 0);
  await gatewayRpc(stack, gateway, "sessions.delete", { key, expectedSessionId: sessionId });
  await assert.rejects(reader.readMessage(second.id), (error: unknown) =>
    error instanceof Error ? wireField(error, "reason") === "message_unavailable" : false,
  );
  if (options.capture) {
    await assertSavedModelTurn(reader, revisionId, secondTurn.turnId, secondTurn.nonce);
    log(`${agent.label}: saved model turn input and answer survived live session deletion`);
    await assertRetainedChat(reader, saved, [secondTurn.text], secondTurn.output);
    await assertRetainedChat(reader, savedStream, [...prefix, streamed.text], streamed.nonce);
    log(`${agent.label}: saved HTTP prompts and replies survived live session deletion`);
    const committed = await assertSavedRuntime(reader, revisionId, secondTurn.turnId, [
      ["message_input", secondTurn.nonce, "agent.message.received"],
      ["message_output", secondTurn.nonce, "agent.message.saved"],
    ]);
    for (const [action, provenance, messageId] of [
      ["agent.message.received", "committed_user_message", ids.second],
      ["agent.message.saved", "committed_assistant_reply", ids.secondReplyId()],
    ]) {
      const facts = committed.filter((event) => event.action === action);
      assert.equal(facts.length, 1, `expected one ${action} for the second turn`);
      assert.equal(facts[0]?.details.provenance, provenance);
      assert.equal(facts[0]?.details.messageId, messageId);
    }
    log(
      `${agent.label}: saved conversation input and reply matched distinct committed history IDs`,
    );
  }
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

const codexWorkspaceFile = "USER.md";

function codexWorkspaceFilePath(namespaceId: string, agentId: string) {
  return `/namespaces/${namespaceId}/agents/${agentId}/workspace/files/${codexWorkspaceFile}`;
}

export async function readCodexWorkspaceFile(
  stack: Pick<SmokeStack, "api" | "namespaceId">,
  agent: Pick<SmokeAgent, "id">,
  content: string,
  onStatus?: (status: number) => void,
): Promise<"confirmed" | "unconfirmed" | "mismatch" | "malformed"> {
  let file: unknown;
  try {
    file = await stack.api("GET", codexWorkspaceFilePath(stack.namespaceId, agent.id), undefined, {
      onStatus,
    });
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
  return (await deployAgentRevision(stack, agent, timing, { signal })).id;
}

export async function deployAgentRevision(
  stack: SmokeStack,
  agent: SmokeAgent,
  timing?: ChannelProxyDeploymentTiming,
  { signal, stopPolling }: DeploymentSignals = {},
): Promise<SubmittedAgentRevision> {
  const measure = channelProxyDeploymentStep(timing);
  const revision = await measure("submit", async () => {
    const revision = await cliJson(stack, ["agent", "deploy", agent.id], signal);
    const id = wireField(revision, "id") as string | null | undefined;
    assert.match(id ?? "", /^rev_/, `${agent.label}: deploy returned no revision`);
    return { id: id!, createdAt: wireField(revision, "createdAt") };
  });
  const options = { context: timing?.context, signal, stopPolling };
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
