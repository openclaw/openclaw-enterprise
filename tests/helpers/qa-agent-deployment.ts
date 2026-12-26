import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  CODEX_FAILURE_OUTPUT_CLASSES,
  PROCESS_EXIT_MAX_STATUS,
} from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { protectedText } from "./qa-secrets.ts";
import { waitFor } from "./qa-wait.ts";

type Revision = { id: string };
// Leave uncertain requests pending. A stop acknowledgement permits observation
// without another POST, or a deliberate redeployment during the HTTP chat test.
export type QaAgentLifecycle = {
  qaPending?: "deploy" | "stop" | { stopRequestedAt: number };
  stopped?: boolean;
  qaOwner?: { closed: boolean };
};

type DeploymentAgent = QaAgentLifecycle & {
  id: string;
  namespaceId: string;
  preset: string;
  revision?: Revision;
  deployRequestId?: string | undefined;
};

// Only the OpenClaw authentication failure diagnostic needs a Kubernetes command.
interface DeploymentFixture {
  api(
    method: "GET" | "POST",
    path: string,
    body?: object,
    options?: { onMeta(meta: unknown): void; onNamespaceNotReady?(): void },
  ): Promise<unknown>;
  record(name: string, value: unknown): Promise<unknown>;
  kubectl?(...args: string[]): Promise<string>;
}
interface DeploymentOptions {
  timeout?: number;
  interval?: number;
  now?: () => number;
  harnessOverrides?: Record<string, unknown>;
}

function record(value: unknown, label: string) {
  const result = asRecord(value);
  assert.ok(result, `expected ${label} to be an object`);
  return result;
}

function list(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `expected ${label} to be an array`);
  return value;
}

function assertRevision(value: unknown): asserts value is Revision {
  assert.ok(typeof asRecord(value)?.id === "string", "expected deployed revision ID");
}

async function recordAuthenticationDiagnostic(
  f: DeploymentFixture,
  agentId: string,
  revisionId: string,
) {
  // A failed deployment holds its Pod for diagnosis. Check delivery and
  // provider rejection there without exporting the Pod's credential.
  try {
    assert.ok(f.kubectl, "authentication diagnostic requires Kubernetes access");
    const data: unknown = JSON.parse(
      await f.kubectl(
        "get",
        "pods",
        "-A",
        "-l",
        `openclaw.dev/agent=${agentId},openclaw.dev/revision=${revisionId},openclaw.dev/workload-role=gateway`,
        "-o",
        "json",
      ),
    );
    const pods = list(record(data, "PodList").items, "PodList items")
      .map((pod) => record(record(pod, "Pod").metadata, "Pod metadata"))
      .filter((metadata) => !metadata.deletionTimestamp);
    assert.equal(pods.length, 1);
    const [metadata] = pods;
    assert.ok(
      metadata && typeof metadata.namespace === "string" && typeof metadata.name === "string",
      "expected diagnostic Pod identity",
    );
    const expected = createHash("sha256")
      .update(await protectedText(process.env.OCC_TEST_QA_OPENAI_KEY_FILE, "model credential"))
      .digest("hex");
    const script = `
            const crypto = require('node:crypto');
            const key = process.env[process.env.OPENCLAW_HARNESS_CREDENTIAL_ENV] ?? '';
            const matchesInput = crypto.createHash('sha256').update(key).digest('hex') === process.argv[1];
            const allowed = new Set(['invalid_api_key', 'insufficient_quota', 'model_not_found', 'unsupported_country_region_territory', 'account_deactivated', 'permission_denied', 'missing_required_parameter', 'invalid_organization', 'project_not_found']);
            fetch('https://api.openai.com/v1/responses', {
              method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
              body: '{}', signal: AbortSignal.timeout(15000),
            }).then(async (response) => {
              const body = await response.json().catch(() => ({}));
              const code = body.error?.code;
              console.log(JSON.stringify({ credentialPresent: key.length > 0, matchesInput, httpStatus: response.status, code: allowed.has(code) ? code : 'other' }));
            }, () => console.log(JSON.stringify({ credentialPresent: key.length > 0, matchesInput, networkFailure: true })));
          `;
    const diagnostic: unknown = JSON.parse(
      await f.kubectl(
        "-n",
        metadata.namespace,
        "exec",
        metadata.name,
        "-c",
        "gateway",
        "--",
        "node",
        "-e",
        script,
        expected,
      ),
    );
    await f.record(`${agentId}-${revisionId}-authentication`, diagnostic);
  } catch {
    await f.record(`${agentId}-${revisionId}-authentication`, {
      unavailable: true,
    });
  }
}

// Recognize only the original assertion, without changing its message, type,
// or enumerable fields. Any stage can throw identical text.
const probeExits = new WeakSet<object>();
export function isCodexModelProbeExit(error: unknown) {
  return typeof error === "object" && error !== null && probeExits.has(error);
}

// Only the terminal hold establishes that the process exited. The wrapper
// can classify a recovered error from the same attempt, so never publish its class.
function probeExit(entry: Record<string, unknown>, stream: unknown) {
  const fields = asRecord(entry.fields);
  if (
    entry.type === "line" &&
    entry.kind === "wrapper" &&
    entry.contentClass === "operational" &&
    entry.level === "error" &&
    entry.truncated === undefined &&
    isDeepStrictEqual(entry.stream, stream) &&
    entry.message === "codex.model_probe" &&
    fields?.code === "MODEL_PROBE_FAILED" &&
    Object.keys(fields).length === 7 &&
    fields.causeKind === "PROCESS_EXIT" &&
    (fields.attempt === 1 || fields.attempt === 2) &&
    typeof fields.exitCode === "number" &&
    Number.isInteger(fields.exitCode) &&
    fields.exitCode >= 1 &&
    fields.exitCode <= PROCESS_EXIT_MAX_STATUS &&
    fields.causeDetail === `exit-${fields.exitCode}` &&
    typeof fields.elapsedMs === "number" &&
    Number.isSafeInteger(fields.elapsedMs) &&
    fields.elapsedMs >= 0 &&
    typeof fields.failureClass === "string" &&
    CODEX_FAILURE_OUTPUT_CLASSES.includes(fields.failureClass) &&
    fields.failureClass !== "timeout"
  ) {
    return { attempt: fields.attempt, detail: fields.causeDetail };
  }
  return undefined;
}

function matchesProbeExit(
  error: Record<string, unknown>,
  page: Record<string, unknown>,
  entries: unknown[],
) {
  const data = asRecord(error.data);
  const held = asRecord(data?.runtimeFailure);
  const cause = asRecord(held?.cause);
  const stream = asRecord(page.stream);
  if (
    typeof error.message !== "string" ||
    Object.keys(error).length !== 3 ||
    !data ||
    Object.keys(data).length !== 1 ||
    held?.component !== "agent" ||
    Object.keys(held).length !== 5 ||
    held.check !== "model-probe" ||
    held.code !== "MODEL_PROBE_FAILED" ||
    typeof held.checkedAt !== "string" ||
    held.checkedAt.length !== 24 ||
    !Number.isFinite(Date.parse(held.checkedAt)) ||
    new Date(held.checkedAt).toISOString() !== held.checkedAt ||
    cause?.kind !== "PROCESS_EXIT" ||
    Object.keys(cause).length !== 2 ||
    stream?.source !== "agent" ||
    stream.restartCount !== 0
  ) {
    return false;
  }

  // At most one earlier attempt may precede the matching exit. Do not pick
  // between repeated or conflicting events, even if the last exit matches.
  let last;
  for (const item of entries) {
    const row = asRecord(item);
    if (!row || row.type !== "line") {
      return false;
    }
    if (typeof row.message !== "string") {
      return false;
    }
    if (!row.message.endsWith(".model_probe")) {
      continue;
    }
    const next = probeExit(row, stream);
    if (!next || (last && next.attempt <= last.attempt)) {
      return false;
    }
    last = next;
  }
  return (
    last !== undefined && cause.detail === last.detail + (last.attempt === 2 ? "-attempt2" : "")
  );
}

// Log lookup is best effort: never replace the deployment refusal with a log-read failure.
async function modelProbeDetail(
  f: DeploymentFixture,
  base: string,
  revisionId: string,
  component: string,
  error: Record<string, unknown>,
) {
  try {
    const logs = await f.api(
      "GET",
      base + `/deployments/${revisionId}/runtime/logs?source=${component}&minLevel=error`,
    );
    const page = record(logs, "log page");
    const entries = list(page.records, "log records");
    const entry = asRecord(
      entries.findLast((item) => {
        const { message } = record(item, "runtime log record");
        if (message === null || message === undefined) {
          return false;
        }
        assert.ok(typeof message === "string", "expected runtime log message");
        return message.endsWith(".model_probe");
      }),
    );
    return {
      text: entry ? ` probe log: ${JSON.stringify(entry.fields ?? {})}` : "",
      matched:
        page.revisionId === revisionId &&
        page.source === "agent" &&
        page.truncated === false &&
        entry !== undefined &&
        matchesProbeExit(error, page, entries),
    };
  } catch {
    return { text: " probe log: unavailable", matched: false };
  }
}

// Deploys a QA Agent's current configuration and waits for the deployment to succeed.
export async function deployQaAgentAndWait(
  f: DeploymentFixture,
  agent: DeploymentAgent,
  { harnessOverrides, ...observation }: DeploymentOptions = {},
) {
  const base = `/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  assert.ok(!agent.qaOwner?.closed, "QA worker already closed");
  assert.ok(typeof agent.qaPending !== "string", "unresolved QA Agent request");
  const priorStop = agent.qaPending;
  const wasStopped = agent.stopped;
  if (agent.qaOwner) {
    agent.qaPending = "deploy";
  }
  agent.stopped = false;
  const revision = await f.api(
    "POST",
    base + "/deploy",
    { development: true, ...(harnessOverrides === undefined ? {} : { harnessOverrides }) },
    {
      // The Controller rejects a non-ready Namespace before admitting a
      // revision. Only that explicit reply leaves the previous stop in force.
      onNamespaceNotReady() {
        if (priorStop) {
          agent.qaPending = priorStop;
        } else {
          delete agent.qaPending;
        }
        agent.stopped = wasStopped === true;
      },
      onMeta(meta) {
        const { requestId } = record(meta, "deployment metadata");
        assert.ok(
          requestId === undefined || typeof requestId === "string",
          "expected deployment request ID",
        );
        agent.deployRequestId = requestId;
      },
    },
  );
  assertRevision(revision);
  if (agent.qaOwner) {
    assert.ok(revision.id.trim(), "expected a deployment revision");
    delete agent.qaPending;
  }
  return observeQaDeployment(f, agent, revision, observation);
}

// A Console submit already created the revision. Observe that same deployment
// without issuing another POST or losing the shared failure diagnostics.
export async function observeQaDeployment(
  f: DeploymentFixture,
  agent: DeploymentAgent,
  revision: Revision,
  {
    timeout = 600_000,
    interval = 1000,
    now = () => Date.now(),
  }: Omit<DeploymentOptions, "harnessOverrides"> = {},
) {
  const base = `/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  agent.revision = revision;
  // A timeout names the deployment's last status and attempt, and how long it had that status
  // (finding 2106: six cells timed out at 600 s with no status).
  let last: Record<string, unknown> | undefined;
  let statusSince = now();
  const observeStatus = (value: Record<string, unknown>) => {
    if (value.status !== last?.status) {
      statusSince = now();
    }
    last = value;
  };
  let confirmedProbeExit = false;
  const status = await waitFor(
    "Agent deployment",
    async () => {
      const value = record(
        await f.api("GET", base + `/deployments/${revision.id}`),
        "deployment status",
      );
      assert.ok(typeof value.status === "string", "expected deployment status");
      const error = asRecord(value.error);
      observeStatus(value);
      if (error?.code === "RUNTIME_AUTHENTICATION_FAILED" && agent.preset === "OpenClaw") {
        await recordAuthenticationDiagnostic(f, agent.id, revision.id);
      }
      // Keep the detailed diagnosis separate from the fixed public observation.
      let probe;
      const component = asRecord(asRecord(error?.data)?.runtimeFailure)?.component;
      if (
        error?.code === "RUNTIME_MODEL_PROBE_FAILED" &&
        typeof component === "string" &&
        component
      ) {
        probe = await modelProbeDetail(f, base, revision.id, component, error);
      }
      const message = `Agent deployment ${value.status}: ${JSON.stringify(value.error)}${probe?.text ?? ""}`;
      confirmedProbeExit =
        value.status === "failed" && agent.preset === "Codex" && probe?.matched === true;
      assert.ok(!["failed", "cancelled"].includes(value.status), message);
      return value.status === "succeeded" && value;
    },
    timeout,
    {
      describe: () => describeDeploymentObservation(last, now() - statusSince),
      interval,
      now,
    },
  ).catch(async (error: unknown) => {
    if (confirmedProbeExit && error instanceof assert.AssertionError) {
      probeExits.add(error);
    }
    // The deployment's Pods, when it has any, show whether it waited on scheduling, an image
    // or a container that does not start.
    if (error instanceof Error && /^Timed out: /.test(error.message)) {
      try {
        const runtime = await f.api("GET", base + `/deployments/${revision.id}/runtime`);
        error.message += `; runtime: ${describeDeploymentRuntime(runtime)}`;
      } catch (runtimeError) {
        const detail = asRecord(runtimeError)?.message ?? runtimeError;
        const message = typeof detail === "string" ? detail : "unknown error";
        error.message += `; runtime unavailable (${message})`;
      }
    }
    throw error;
  });
  await f.record(`${agent.preset}-${agent.id}-${revision.id}-deployment`, {
    agentId: agent.id,
    revisionId: revision.id,
    status,
  });
  return { revision, status };
}

// The last deployment observation, without native text: the API returns allowlisted codes and
// messages only.
export function describeDeploymentObservation(
  value: Record<string, unknown> | undefined,
  statusForMs: number,
) {
  if (!value) {
    return "none";
  }
  const progress = asRecord(value.progress);
  return JSON.stringify({
    status: value.status,
    statusForMs,
    lastAttempt: progress?.lastAttempt ?? null,
    nextAttemptAt: progress?.nextAttemptAt ?? null,
    error: asRecord(value.error)?.code ?? null,
  });
}

// Runtime text reaches the API as Kubernetes sent it, and OCC may shorten it there. QA
// redaction replaces whole registered values, so a shortened string could keep part of one.
// The timeout therefore names only familiar Kubernetes words and says "other" for the rest;
// event messages are left out.
const familiarPodPhases = new Set(["Pending", "Running", "Succeeded", "Failed", "Unknown"]);
const familiarContainerReasons = new Set([
  "ContainerCreating",
  "PodInitializing",
  "CrashLoopBackOff",
  "ImagePullBackOff",
  "ErrImagePull",
  "ErrImageNeverPull",
  "InvalidImageName",
  "CreateContainerConfigError",
  "CreateContainerError",
  "RunContainerError",
  "PreStartHookError",
  "PostStartHookError",
  "StartError",
  "ContainerCannotRun",
  "ContainerStatusUnknown",
  "Completed",
  "Error",
  "OOMKilled",
  "DeadlineExceeded",
]);
const familiarEventReasons = new Set([
  "FailedScheduling",
  "FailedMount",
  "FailedAttachVolume",
  "FailedCreatePodSandBox",
  "FailedKillPod",
  "FailedPreStopHook",
  "FailedPostStartHook",
  "FailedSync",
  "FailedCreate",
  "Failed",
  "BackOff",
  "Unhealthy",
  "ProbeWarning",
  "InspectFailed",
  "ErrImageNeverPull",
  "NetworkNotReady",
  "Evicted",
  "NodeNotReady",
  "OutOfmemory",
  "OutOfcpu",
]);

function familiar(words: ReadonlySet<string>, value: unknown) {
  if (value === null || value === undefined) {
    return value;
  }
  return typeof value === "string" && words.has(value) ? value : "other";
}

export function describeDeploymentRuntime(value: unknown) {
  const runtime = asRecord(value);
  const pods = list(runtime?.pods ?? [], "runtime Pods")
    .slice(0, 4)
    .map((item) => {
      const pod = record(item, "runtime Pod");
      return {
        role: pod.role,
        phase: familiar(familiarPodPhases, pod.phase),
        ready: pod.ready,
        containers: list(pod.containers ?? [], "runtime containers").map((item) => {
          const { name, state, reason, restartCount } = record(item, "runtime container");
          return { name, state, reason: familiar(familiarContainerReasons, reason), restartCount };
        }),
        // The API lists events newest first. Never copy event messages into the timeout.
        warnings: list(pod.events ?? [], "Pod events")
          .map((event) => record(event, "Pod event"))
          .filter(({ type }) => type === "Warning")
          .slice(0, 3)
          .map(({ reason, count }) => ({ reason: familiar(familiarEventReasons, reason), count })),
      };
    });
  return JSON.stringify({ pods, ...(runtime?.harness ? { harness: runtime.harness } : {}) });
}
