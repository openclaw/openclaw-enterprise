import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createSecureContext } from "node:tls";
import type { AgentAuditPage } from "../../../packages/contracts/src/index.ts";
import { configureModelProviderDNS } from "../../../tests/helpers/runtime-model-provider.ts";
import {
  minute,
  modelAddress,
  modelContainer,
  modelNetwork,
  nodeModelAddress,
  noncePattern,
  occ,
  run,
  slotNames,
  waitFor,
  workDirectory,
  type RunOptions,
} from "./process.ts";

type Api = (
  method: string,
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal | undefined },
) => Promise<unknown>;

export class MalformedSuccessfulApiReplyError extends Error {}

export function createApi(origin: string, key: string) {
  return async (
    method: string,
    path: string,
    body?: unknown,
    options?:
      | { signal?: AbortSignal | undefined; response?: never }
      | { response: "chat" | "chat_stream"; signal: AbortSignal; expectedStatus: number },
  ) => {
    const url = new URL(path, origin);
    assert.equal(
      url.origin,
      origin,
      "refusing to send the smoke key outside the controller origin",
    );
    let response: Response;
    try {
      const signal = options?.signal ?? AbortSignal.timeout(30_000);
      const json = body === undefined ? undefined : JSON.stringify(body);
      // Fetch can resend buffered bodies on HTTP 421. Give PUT a one-shot stream.
      const putBody =
        json !== undefined && method.toUpperCase() === "PUT" ? new Blob([json]) : undefined;
      response = await fetch(url, {
        method,
        redirect: "error",
        signal,
        headers: {
          // This smoke rolls the API Deployment. Do not retain a NodePort connection
          // to a Pod that can be removed during the next rollout.
          connection: "close",
          "x-api-key": key,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(putBody ? { "content-length": String(putBody.size) } : {}),
        },
        body: putBody?.stream() ?? json ?? null,
        ...(putBody ? { duplex: "half" as const } : {}),
      });
    } catch (error) {
      const failure = error as Error & { cause?: NodeJS.ErrnoException };
      const cause = failure.cause ? `: ${failure.cause.code ?? ""} ${failure.cause.message}` : "";
      throw new Error(`${method} ${path}: ${failure.message}${cause}`, { cause: error });
    }
    const text = await response.text();
    if (options?.response === "chat_stream") {
      assert.equal(response.status, options.expectedStatus, `${method} ${path}: chat failed`);
      assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream(?:;|$)/u);
      return { body: text, requestId: response.headers.get("x-request-id") };
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(text);
    } catch {
      const message = `${method} ${path}: HTTP ${response.status} without JSON`;
      throw response.ok ? new MalformedSuccessfulApiReplyError(message) : new Error(message);
    }
    // The chat route returns native Chat Completions JSON. Keep its body out of failure logs.
    if (options?.response === "chat") {
      assert.equal(response.status, options.expectedStatus, `${method} ${path}: chat failed`);
      return { body: envelope, requestId: response.headers.get("x-request-id") };
    }
    if (!response.ok) {
      throw new Error(
        `${method} ${path}: HTTP ${response.status} ${JSON.stringify(wireField(envelope, "error"))}`,
      );
    }
    if (envelope === null) {
      throw new MalformedSuccessfulApiReplyError(
        `${method} ${path}: HTTP ${response.status} without a response envelope`,
      );
    }
    return wireField(envelope, "data");
  };
}

// Use JavaScript property access at the wire boundary. Missing fields stay
// undefined, null field values stay null, and invalid receivers fail where read.
export function wireField(value: unknown, key: string): unknown {
  return (value as Record<string, unknown>)[key];
}

export const clusterName = slotNames.cluster;
const watchLog = join(workDirectory, "cluster-watch.log");

// `occ dev up` deletes its cluster when a step fails, so record what the
// cluster looked like while it was being installed. On success, stop and reap
// any optional capture. On failure, preserve its output and take a final snapshot.
export function watchCluster({ directory = workDirectory, intervalMs = 30_000 } = {}) {
  const kubeconfig = join(directory, "watch-kubeconfig");
  const captureLog = join(directory, "cluster-watch.log");
  const wake = new AbortController();
  const stopCapture = new AbortController();
  let finalCapture = false;
  const capture = async (signal?: AbortSignal) => {
    const runCapture = (command: string, args: string[], options?: RunOptions) =>
      run(command, args, { ...options, signal });
    const record = async (label: string, command: string, args: string[]) => {
      try {
        const { stdout } = await runCapture(command, args, { timeout: minute });
        await appendFile(captureLog, `----- ${new Date().toISOString()} ${label}\n${stdout}\n`);
      } catch (error) {
        if (!signal?.aborted) {
          await appendFile(
            captureLog,
            `----- ${label} unavailable: ${(error as Error).message.slice(0, 300)}\n`,
          );
        }
      }
    };
    try {
      const { stdout } = await runCapture("k3d", ["kubeconfig", "get", clusterName], {
        timeout: minute,
      });
      await writeFile(kubeconfig, stdout, { mode: 0o600 });
    } catch {
      return;
    }
    const k = ["--kubeconfig", kubeconfig];
    await record("pods", "kubectl", [...k, "get", "pods", "-A", "-o", "wide"]);
    await record("warning events", "kubectl", [
      ...k,
      "get",
      "events",
      "-A",
      "--field-selector",
      "type!=Normal",
    ]);
    await record("node conditions", "kubectl", [
      ...k,
      "get",
      "nodes",
      "-o",
      'jsonpath={range .items[*].status.conditions[*]}{.type}={.status} {.message}{"\\n"}{end}{.items[*].spec.taints}',
    ]);
    try {
      const { stdout } = await runCapture("kubectl", [...k, "get", "pods", "-A", "-o", "json"]);
      for (const pod of podList(stdout)) {
        const ready = pod.status?.conditions?.some(
          ({ type, status }) => type === "Ready" && status === "True",
        );
        const age = Date.now() - Date.parse(pod.metadata.creationTimestamp);
        if (!ready && pod.status?.phase !== "Succeeded" && age > 90_000) {
          await record(`describe ${pod.metadata.namespace}/${pod.metadata.name}`, "kubectl", [
            ...k,
            "-n",
            pod.metadata.namespace,
            "describe",
            "pod",
            pod.metadata.name,
          ]);
          await record(`logs ${pod.metadata.namespace}/${pod.metadata.name}`, "kubectl", [
            ...k,
            "-n",
            pod.metadata.namespace,
            "logs",
            pod.metadata.name,
            "--all-containers",
            "--tail",
            "40",
          ]);
        }
      }
    } catch {
      // The cluster may be going away.
    }
  };
  const loop = (async () => {
    while (!wake.signal.aborted) {
      try {
        await delay(intervalMs, undefined, { signal: wake.signal });
      } catch {
        break;
      }
      await capture(stopCapture.signal);
    }
    if (finalCapture) {
      await capture();
    }
  })();
  return async ({ finalCapture: final = false } = {}) => {
    finalCapture = final;
    wake.abort();
    if (!final) {
      stopCapture.abort();
    }
    await loop;
  };
}

async function printWatchLog() {
  try {
    const text = await readFile(watchLog, "utf8");
    process.stdout.write(`----- cluster watch (last 60000 bytes)\n${text.slice(-60_000)}\n`);
  } catch {
    process.stdout.write("----- cluster watch: nothing recorded\n");
  }
}

// Fields read from Kubernetes core/v1 Pod JSON. The same listing feeds the
// setup watcher and Agent workload checks.
export interface Pod {
  metadata: {
    namespace: string;
    name: string;
    uid: string;
    creationTimestamp: string;
    deletionTimestamp?: string | null;
    ownerReferences?: {
      apiVersion: string;
      kind: string;
      name: string;
      uid: string;
      controller?: boolean;
    }[];
    labels?: Record<string, string>;
  };
  spec?: {
    volumes?: { name: string; configMap?: { name?: string }; secret?: { secretName?: string } }[];
  };
  status?: {
    phase?: string;
    conditions?: { type: string; status: string; lastTransitionTime?: unknown }[];
    containerStatuses?: {
      name: string;
      containerID?: string;
      ready?: boolean;
      restartCount?: number;
      state?: { running?: { startedAt?: unknown }; waiting?: unknown; terminated?: unknown };
      lastState?: { terminated?: unknown };
    }[];
  };
}

export function podList(stdout: string): Pod[] {
  const list: unknown = JSON.parse(stdout);
  // kubectl serializes the core/v1 PodList. Retain the original item objects
  // and let each observation consume its own fields.
  return wireField(list, "items") as Pod[];
}

// Projection of the state emitted by occ dev up for its Kubernetes preset.
interface LocalSetupState {
  keyPath: string;
  cluster: string;
  apiPort: number;
  browserOrigin?: string;
  platformNamespace: string;
}

export interface LocalSetup {
  directory: string;
  state: LocalSetupState;
  keyPath: string;
  kubeconfig: string;
  context: string;
  origin: string;
  api: ReturnType<typeof createApi>;
}

export interface SmokeAgent {
  label: string;
  id: string;
  stoppedGatewayLogs?: string[];
}

export interface SmokeStack extends LocalSetup {
  agents: SmokeAgent[];
  namespaceId: string;
}

function localApiOrigin(port: number): string {
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, "Invalid Local Setup API port");
  const url = new URL("http://127.0.0.1");
  url.port = String(port);
  return url.origin;
}

export async function startLocalSetup(
  environment: NodeJS.ProcessEnv & { OCC_DEVELOPMENT_STATE_DIRECTORY: string },
  { privateInstall = false } = {},
): Promise<LocalSetup> {
  if (privateInstall) {
    // Private acceptance retains only named stages, never installation or cluster logs.
    await run(occ, ["dev", "up"], { env: environment, timeout: 30 * minute });
  } else {
    const stopWatching = watchCluster();
    try {
      await run(occ, ["dev", "up"], { env: environment, timeout: 25 * minute, label: "dev-up" });
    } catch (error) {
      try {
        await stopWatching({ finalCapture: true });
      } catch {
        // Watcher diagnostics are supplemental to the installation failure.
      }
      await printWatchLog();
      throw error;
    }
    await stopWatching();
  }
  const directory = environment.OCC_DEVELOPMENT_STATE_DIRECTORY;
  const storedState: unknown = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
  const state = storedState as LocalSetupState;
  const origin = localApiOrigin(state.apiPort);
  const key: unknown = JSON.parse(await readFile(state.keyPath, "utf8"));
  return {
    directory,
    state,
    keyPath: state.keyPath,
    kubeconfig: join(directory, "kubeconfig"),
    context: `k3d-${state.cluster}`,
    origin,
    api: createApi(origin, wireField(wireField(key, "data"), "key") as string),
  };
}

export type KubernetesAccess = Pick<LocalSetup, "kubeconfig" | "context" | "state"> & {
  commandOptions?: Pick<RunOptions, "env" | "signal">;
};

export function kubectl(
  stack: KubernetesAccess,
  args: readonly string[],
  options: RunOptions = {},
) {
  return run("kubectl", ["--kubeconfig", stack.kubeconfig, "--context", stack.context, ...args], {
    timeout: 2 * minute,
    ...stack.commandOptions,
    ...options,
  });
}

export async function signInConsole(
  stack: Pick<LocalSetup, "directory" | "state">,
  credentials: { email: string; password: string },
): Promise<Api> {
  const { cookieHeaderFromSetCookie } = await import("../../../packages/utils/src/index.ts");
  assert.ok(stack.state.browserOrigin, "Local Setup did not record the Console origin");
  const origin = new URL(stack.state.browserOrigin);
  assert.equal(origin.protocol, "https:");
  assert.equal(origin.hostname, `console.${stack.state.cluster}.oce.localhost`);
  const agent = new HttpsAgent({
    secureContext: createSecureContext({
      ca: await readFile(join(stack.directory, "browser-ca.crt")),
    }),
  });
  const signIn = "/api/auth/sign-in/email";
  let cookie = "";
  const api: Api = (method, path, body, options) => {
    const url = new URL(path, origin);
    assert.equal(url.origin, origin.origin, "refusing to send credentials outside the Console");
    const content = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolveResponse, reject) => {
      // Use the real Console ingress and verify its hostname against the Local Setup CA.
      const request = httpsRequest(
        {
          hostname: "127.0.0.1",
          servername: origin.hostname,
          port: origin.port || 443,
          path: url.pathname + url.search,
          agent,
          rejectUnauthorized: true,
          method,
          headers: {
            host: origin.host,
            origin: origin.origin,
            ...(cookie === "" ? {} : { cookie }),
            ...(content === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(content),
                }),
          },
          signal: options?.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
            : AbortSignal.timeout(30_000),
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("error", reject);
          response.once("end", () => {
            const status = response.statusCode ?? 500;
            if (status < 200 || status >= 300) {
              const error = new Error(`${method} ${url.pathname}: HTTP ${status}`);
              try {
                const envelope: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                const reason = wireField(wireField(envelope, "error"), "reason");
                if (reason === "message_unavailable" || reason === "revision_unavailable") {
                  Object.assign(error, { reason });
                }
              } catch {
                // Keep the HTTP failure when the response has no JSON error envelope.
              }
              reject(error);
              return;
            }
            if (path === signIn) {
              cookie = cookieHeaderFromSetCookie(response.headers["set-cookie"]);
              resolveResponse(undefined);
              return;
            }
            try {
              const envelope: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
              resolveResponse(wireField(envelope, "data"));
            } catch {
              reject(new Error(`${method} ${url.pathname}: invalid JSON response`));
            }
          });
        },
      );
      request.once("error", reject);
      request.end(content);
    });
  };
  await api("POST", signIn, credentials);
  assert.ok(cookie.length > 0, "Console sign-in returned no session cookie");
  return api;
}

export async function setLocalSetupAudit(
  stack: Pick<LocalSetup, "directory" | "context" | "kubeconfig" | "state">,
  enabled: boolean,
  options?: RunOptions,
  openShellExporterSecret?: string,
) {
  // Later Helm upgrades read this file. A command-line override alone lets
  // channel setup reset the audit switch and restart serving Gateways.
  const valuesPath = join(stack.directory, "helm-values.json");
  const values = JSON.parse(await readFile(valuesPath, "utf8")) as {
    controlPlaneAudit?: { enabled: boolean; openShellExporterSecret?: string };
  };
  values.controlPlaneAudit = {
    ...values.controlPlaneAudit,
    enabled,
    ...(openShellExporterSecret ? { openShellExporterSecret } : {}),
  };
  await writeFile(valuesPath, JSON.stringify(values), { mode: 0o600 });
  await run(
    "helm",
    [
      "upgrade",
      "openclaw-enterprise",
      "deploy/helm/openclaw-enterprise",
      "--namespace",
      stack.state.platformNamespace,
      "--kubeconfig",
      stack.kubeconfig,
      "--kube-context",
      stack.context,
      "-f",
      valuesPath,
      "--wait",
      "--timeout",
      "5m",
    ],
    { timeout: 6 * minute, ...options },
  );

  // Helm checks the Pod directly. Wait for the local proxy to reach the
  // replacement API through its Service before sending the next request.
  const ready = new URL("/readyz", localApiOrigin(stack.state.apiPort));
  await waitFor(
    "the local API after the audit setting changes",
    async () => {
      const timeout = AbortSignal.timeout(3000);
      const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      try {
        const response = await fetch(ready, { redirect: "error", signal });
        await response.body?.cancel();
        return { done: response.status === 200, state: response.status };
      } catch {
        options?.signal?.throwIfAborted();
        return { done: false, state: "unreachable" };
      }
    },
    minute,
  );
}

type InstalledAuditStack = Pick<LocalSetup, "kubeconfig" | "context" | "state">;

async function queryAudit(
  stack: InstalledAuditStack,
  parameters: Record<string, string>,
  query: string,
  options?: RunOptions,
) {
  const { stdout } = await kubectl(
    stack,
    [
      "-n",
      stack.state.platformNamespace,
      "exec",
      "-i",
      "statefulset/postgres",
      "-c",
      "postgres",
      "--",
      "psql",
      "-X",
      "-q",
      "-t",
      "-A",
      "--set",
      "ON_ERROR_STOP=1",
      ...Object.entries(parameters).flatMap(([name, value]) => ["--set", `${name}=${value}`]),
      "--username",
      "postgres",
      "--dbname",
      "openclaw_enterprise",
    ],
    { ...options, input: query },
  );
  return stdout.trim();
}

function queryRevision(
  stack: InstalledAuditStack,
  revisionId: string,
  query: string,
  options?: RunOptions,
) {
  return queryAudit(stack, { revision_id: revisionId }, query, options);
}

export async function checkMessageDisclosure(
  stack: InstalledAuditStack,
  eventId: string,
  text: string,
  readMessage: (id: string) => Promise<unknown>,
) {
  const query = (sql: string) => queryAudit(stack, { event_id: eventId }, sql);
  const match = `action = 'openclaw.audit.agent.message.read' AND details->>'auditEventId' = :'event_id'`;
  // The receipt names the linked event. Neither its details nor its metadata may copy the text.
  const receipt = await query(`SELECT details FROM occ.audit_events WHERE ${match};`);
  assert.ok(!receipt.includes(text), "the disclosure receipt contains the chat message");
  const details = JSON.parse(receipt) as Record<string, unknown>;
  delete details.__occAuditMetadata;
  assert.deepEqual(details, { auditEventId: eventId });
  // Refuse only this message's next receipt. Fail closed despite valid grants and history.
  const constraint = `smoke_disclosure_${randomUUID().replaceAll("-", "")}`;
  await query(
    `ALTER TABLE occ.audit_events ADD CONSTRAINT ${constraint} CHECK (NOT (${match})) NOT VALID;`,
  );
  try {
    await assert.rejects(readMessage(eventId), /HTTP 503$/);
  } finally {
    await query(`ALTER TABLE occ.audit_events DROP CONSTRAINT ${constraint};`);
  }
}

export async function checkHistoricalAuditMessage(
  stack: InstalledAuditStack,
  eventId: string,
  text: string,
  readMessage: (id: string) => Promise<unknown>,
) {
  // In this disposable database only, the administrator briefly disables the
  // append-only trigger inside one transaction to age a genuine event. Its
  // identity, active revision, and saved Gateway message remain unchanged.
  const aged = await queryAudit(
    stack,
    { event_id: eventId },
    `BEGIN;
     ALTER TABLE occ.audit_events DISABLE TRIGGER audit_events_are_append_only;
     UPDATE occ.audit_events SET occurred_at = clock_timestamp() - interval '25 hours'
       WHERE id = :'event_id' RETURNING id;
     ALTER TABLE occ.audit_events ENABLE TRIGGER audit_events_are_append_only;
     COMMIT;`,
  );
  assert.equal(aged, eventId);
  const result = await readMessage(eventId);
  const event = wireField(result, "event");
  const message = wireField(result, "message");
  assert.ok(Date.parse(String(wireField(event, "occurredAt"))) < Date.now() - 24 * 60 * minute);
  assert.ok(
    wireField(message, "text") === text,
    "historical audit lookup returned another message",
  );
}

const runtimeRows = `FROM occ.audit_events
  WHERE kind = 'runtime_activity' AND details->>'agentRevisionId' = :'revision_id'`;

export async function withRefusedToolAdmission<T>(
  stack: InstalledAuditStack,
  revisionId: string,
  send: () => Promise<T>,
) {
  const constraint = `smoke_tool_${randomUUID().replaceAll("-", "")}`;
  const query = (sql: string) => queryRevision(stack, revisionId, sql);
  // Reject the admission for the real file read while allowing its request and turn records.
  await query(`ALTER TABLE occ.audit_events ADD CONSTRAINT ${constraint} CHECK (NOT (
    kind = 'runtime_activity' AND details->>'agentRevisionId' = :'revision_id'
    AND action = 'openclaw.runtime.tool_attempt.admitted' AND details->>'toolName' = 'read'
  )) NOT VALID;`);
  try {
    const reply = await send();
    const { stdout } = await kubectl(stack, [
      "logs",
      "-n",
      stack.state.platformNamespace,
      "statefulset/postgres",
      "-c",
      "postgres",
      "--since=2m",
    ]);
    assert.ok(stdout.includes(constraint), "PostgreSQL did not receive the refused tool admission");
    return reply;
  } finally {
    await query(`ALTER TABLE occ.audit_events DROP CONSTRAINT ${constraint};`);
  }
}

const apiDeployment = "deployment/openclaw-enterprise-api";
const queueCommand = "/app/packages/occ/src/state/http-chat-audit-queue.ts";

async function runInApi(stack: InstalledAuditStack, args: string[], input = "") {
  const pod = ["-n", stack.state.platformNamespace, "exec", "-i", apiDeployment, "-c", "api"];
  const { stdout } = await kubectl(stack, [...pod, "--", "node", ...args], { input });
  return stdout.trim();
}

type QueuedEvent = { id: string; action: string; retry_at: number };

async function pendingHttpAudit(stack: InstalledAuditStack): Promise<QueuedEvent[]> {
  return JSON.parse(await runInApi(stack, [queueCommand, "status"]));
}

function queuedRecords(events: QueuedEvent[], expected: string[]) {
  assert.deepEqual(events.map(({ action }) => action).sort(), expected);
  return events
    .map(({ action, id }) => `${action}|${id}`)
    .sort()
    .join("\n");
}

async function waitForDelivery(stack: InstalledAuditStack) {
  await waitFor(
    "HTTP chat audit delivery after recovery",
    async () => ({ done: (await pendingHttpAudit(stack)).length === 0 }),
    minute,
  );
}

export async function checkHttpChatDelivery(
  stack: InstalledAuditStack,
  revisionId: string,
  send: () => Promise<{ requestId: string; turnId: string }>,
  expectUnavailable: () => Promise<unknown>,
  countModelRequests: () => Promise<number>,
) {
  const constraint = `smoke_http_${randomUUID().replaceAll("-", "")}`;
  const agentAdmission =
    "action = 'openclaw.agents.chat.admitted' AND details->>'revisionId' = :'revision_id'";
  const query = (sql: string, requestId = "") =>
    queryAudit(stack, { revision_id: revisionId, request_id: requestId }, sql);
  const request = "details->'__occAuditMetadata'->>'requestId' = :'request_id'";
  const records = (requestId: string) =>
    query(
      `SELECT action, id FROM occ.audit_events
      WHERE ${request} AND action <> 'openclaw.api.request.result' ORDER BY action, id`,
      requestId,
    );

  // Refuse the receipt, both admissions and the result in PostgreSQL.
  // The same request must still reach the Gateway and get a reply.
  await query(`ALTER TABLE occ.audit_events ADD CONSTRAINT ${constraint} CHECK (NOT (
    (action IN ('openclaw.api.request.received','openclaw.api.request.admitted') AND details->>'operationId' = 'chatWithAgent')
    OR (${agentAdmission})
    OR (action = 'openclaw.agents.chat.completed' AND details->>'revisionId' = :'revision_id')
  )) NOT VALID`);
  let reply;
  let queued;
  let requests;
  try {
    reply = await send();
    requests = await countModelRequests();
    const { requestId } = reply;
    const pending = await waitFor(
      "the deferred HTTP audit write",
      async () => {
        const events = await pendingHttpAudit(stack);
        return {
          done: events.length === 4 && events.some((e) => e.retry_at > Date.now()),
          value: events,
        };
      },
      minute,
    );
    assert.ok(pending);
    queued = queuedRecords(pending, [
      "openclaw.agents.chat.admitted",
      "openclaw.agents.chat.completed",
      "openclaw.api.request.admitted",
      "openclaw.api.request.received",
    ]);
    assert.equal(await records(requestId), "");
  } finally {
    await queryAudit(stack, {}, `ALTER TABLE occ.audit_events DROP CONSTRAINT ${constraint}`, {
      signal: undefined,
    });
  }
  const { requestId } = reply;
  await waitForDelivery(stack);
  assert.equal(await records(requestId), queued, "retry changed the HTTP records");
  assert.equal(await countModelRequests(), requests, "HTTP audit retry repeated the chat");

  // If the queue itself cannot save the admission, the model must receive no request.
  const queueSql = (sql: string) =>
    runInApi(stack, [
      "-e",
      `
    const db = new (require("node:sqlite").DatabaseSync)(
      "/var/lib/occ/http-chat-audit/pending/events.sqlite", {timeout: 5000}
    );
    db.exec(process.argv[1]);
    db.close();`,
      sql,
    ]);
  await queueSql(`CREATE TRIGGER ${constraint} BEFORE INSERT ON events
    WHEN json_extract(NEW.payload, '$.action') = 'openclaw.agents.chat.admitted'
    BEGIN SELECT RAISE(ABORT, 'test queue failure'); END`);
  try {
    await expectUnavailable();
    assert.equal(await countModelRequests(), requests, "chat ran without a saved admission");
  } finally {
    await queueSql(`DROP TRIGGER ${constraint}`);
  }
  return reply.turnId;
}

async function sendWhileOffline(stack: LocalSetup, agent: SmokeAgent, nonce: string) {
  // Kubernetes can remove an unready API from its Service. Send this request
  // directly to the running API Pod. Pass the valid test key only on stdin.
  const stdout = await runInApi(
    stack,
    [
      "--input-type=module",
      "-e",
      `
      import {readFileSync} from 'node:fs';
      const {data} = JSON.parse(readFileSync(0, "utf8"));
      const url = "http://" + process.env.OCC_HOST + ":" + process.env.OCC_PORT;
      const reply = await fetch(url + "/agents/" + process.argv[1] + "/chat", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(30000),
        headers: {"x-api-key": data.key, "content-type": "application/json"},
        body: JSON.stringify({messages: [{role: "user", content: process.argv[2]}]}),
      });
      console.log(reply.status, reply.headers.get("x-request-id"));`,
      agent.id,
      nonce,
    ],
    await readFile(stack.keyPath, "utf8"),
  );
  const [status, id] = stdout.split(" ");
  assert.equal(status, "503");
  assert.ok(id && id !== "null");
  return id;
}

export async function checkPostgresOutage(
  stack: LocalSetup,
  agent: SmokeAgent,
  revisionId: string,
) {
  // Stop only the PostgreSQL instance in the disposable First Agent cluster.
  assert.equal(stack.state.cluster, clusterName);
  assert.equal(stack.context, `k3d-${clusterName}`);
  const cmd = (...args: string[]) => kubectl(stack, ["-n", stack.state.platformNamespace, ...args]);
  const postgres = "statefulset/postgres";
  const processBefore = await apiProcess(stack);
  const nonce = `OCE_SMOKE_${randomUUID()}`;
  const blockedNonce = `OCE_SMOKE_${randomUUID()}`;
  const requestsFor = (events: Awaited<ReturnType<typeof modelEvents>>, text: string) =>
    events.filter((event) => event.event === "request" && event.text === text).length;
  const latest = () =>
    queryRevision(
      stack,
      revisionId,
      `
    SELECT details->'__occAuditMetadata'->>'requestId' FROM occ.audit_events
    WHERE action = 'openclaw.agents.chat.admitted' AND details->>'revisionId' = :'revision_id'
    ORDER BY occurred_at DESC LIMIT 1`,
    );
  const previous = await latest();
  let requestId;
  let blockedId;
  let queued;
  let requestsBeforeRecovery: number;
  // Keep the model from answering before PostgreSQL stops. Admission and the
  // final permission check then use the same request on opposite sides of the outage.
  await run("docker", ["pause", modelContainer]);
  try {
    const response = stack
      .api(
        "POST",
        `/agents/${agent.id}/chat`,
        {
          user: randomUUID(),
          messages: [
            { role: "user", content: `Reply with exactly this nonce and no other text: ${nonce}` },
          ],
        },
        { response: "chat", signal: AbortSignal.timeout(minute), expectedStatus: 200 },
      )
      .then(
        () => "completed",
        () => "interrupted",
      );
    try {
      requestId = await waitFor(
        "HTTP admission before stopping PostgreSQL",
        async () => {
          const id = await latest();
          return { done: !!id && id !== previous, value: id };
        },
        minute,
      );
      assert.ok(requestId);
      await cmd("scale", postgres, "--replicas=0");
      await cmd("wait", "--for=delete", "pod/postgres-0", "--timeout=60s");
    } finally {
      await run("docker", ["unpause", modelContainer]);
    }
    assert.equal(await response, "interrupted", "permission recheck must fail without PostgreSQL");
    blockedId = await sendWhileOffline(stack, agent, blockedNonce);
    assert.notEqual(blockedId, requestId);
    queued = await waitFor(
      "both requests recorded on disk while PostgreSQL is down",
      async () => {
        const events = await pendingHttpAudit(stack);
        return { done: events.length >= 3, value: events };
      },
      minute,
    );
    assert.ok(queued);
    const beforeRecovery = await modelEvents();
    requestsBeforeRecovery = requestsFor(beforeRecovery, nonce);
    assert.ok(requestsBeforeRecovery > 0, "the admitted chat never reached the model");
    assert.equal(
      requestsFor(beforeRecovery, blockedNonce),
      0,
      "the rejected chat reached the model",
    );
    // Remove the original API before recovery. Only a replacement with access
    // to the same disk can deliver this record. The model must not run again.
    await cmd("scale", apiDeployment, "--replicas=0");
    await cmd(
      "wait",
      "--for=delete",
      "pods",
      "-l",
      "app.kubernetes.io/component=api",
      "--timeout=60s",
    );
  } finally {
    await cmd("scale", postgres, "--replicas=1");
    await cmd("rollout", "status", postgres, "--timeout=90s");
    await cmd("scale", apiDeployment, "--replicas=1");
    await cmd("rollout", "status", apiDeployment, "--timeout=90s");
  }
  assert.notEqual((await apiProcess(stack)).podUid, processBefore.podUid);
  await waitForDelivery(stack);
  const result = await queryAudit(
    stack,
    { request_id: requestId, blocked_id: blockedId },
    `SELECT action, id FROM occ.audit_events
     WHERE (action = 'openclaw.agents.chat.interrupted'
        AND details->'__occAuditMetadata'->>'requestId' = :'request_id')
        OR details->'__occAuditMetadata'->>'requestId' = :'blocked_id'
     ORDER BY action, id`,
  );
  assert.equal(
    result,
    queuedRecords(queued, [
      "openclaw.agents.chat.interrupted",
      "openclaw.api.request.received",
      "openclaw.api.request.result",
    ]),
  );
  // A failed permission check is neither a policy denial nor an authorized turn.
  const failure = await queryAudit(
    stack,
    { blocked_id: blockedId },
    `
    SELECT outcome, details->'__occAuditMetadata'->>'reasonCode',
      details->'__occAuditMetadata'->'actor'->>'unresolved', resource_kind
    FROM occ.audit_events
    WHERE action = 'openclaw.api.request.result' AND details->'__occAuditMetadata'->>'requestId' = :'blocked_id'`,
  );
  assert.equal(failure, "failure|PERMISSION_CHECK_UNAVAILABLE|true|installation");
  const afterRecovery = await modelEvents();
  assert.equal(
    requestsFor(afterRecovery, nonce),
    requestsBeforeRecovery,
    "audit recovery repeated the chat",
  );
  assert.equal(requestsFor(afterRecovery, blockedNonce), 0, "the rejected chat reached the model");
}

export async function withRefusedTurnWrite<T>(
  stack: InstalledAuditStack & KubernetesAccess,
  revisionId: string,
  send: () => Promise<T>,
  restart?: () => Promise<void>,
) {
  const marker = `smoke_audit_${randomUUID().replaceAll("-", "")}`;
  const action = "openclaw.runtime.turn.started";
  const query = (sql: string, options?: RunOptions) =>
    queryAudit(stack, { revision_id: revisionId, action }, sql, options);
  // PostgreSQL logs the rejected event ID. Compare it with the audit API after recovery.
  const pattern = new RegExp(`${marker} (aud_[a-f0-9-]{36})`);
  try {
    await query(`
      BEGIN;
      CREATE FUNCTION occ.${marker}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION '% %', TG_NAME, NEW.id; END;
      $$;
      CREATE TRIGGER ${marker} BEFORE INSERT ON occ.audit_events FOR EACH ROW
        WHEN (NEW.kind = 'runtime_activity'
          AND NEW.details->>'agentRevisionId' = :'revision_id'
          AND NEW.action = :'action')
        EXECUTE FUNCTION occ.${marker}();
      COMMIT;
    `);
    const turn = await send();
    const refusedId = await waitFor(
      `PostgreSQL to refuse ${action} on ${revisionId}`,
      async () => {
        const { stdout } = await kubectl(stack, [
          "logs",
          "-n",
          stack.state.platformNamespace,
          "statefulset/postgres",
          "-c",
          "postgres",
          "--since=2m",
        ]);
        const id = pattern.exec(stdout)?.[1];
        return { done: id !== undefined, value: id };
      },
      minute,
    );
    assert.ok(refusedId);
    await restart?.();
    return { turn, refusedId };
  } finally {
    // Remove the trigger even if the test canceled the request.
    await query(
      `
      BEGIN;
      DROP TRIGGER IF EXISTS ${marker} ON occ.audit_events;
      DROP FUNCTION IF EXISTS occ.${marker}();
      COMMIT;
    `,
      { signal: undefined },
    );
  }
}

export async function withRefusedAgentRuntimeWrites<T>(
  stack: InstalledAuditStack & KubernetesAccess,
  agentId: string,
  exercise: (controls: {
    refused: () => Promise<Map<string, Set<string>>>;
    refuseRevision: (revisionId: string) => Promise<void>;
  }) => Promise<T>,
) {
  const marker = `smoke_audit_${randomUUID().replaceAll("-", "")}`;
  const query = (sql: string, options?: RunOptions) =>
    queryAudit(stack, { agent_id: agentId }, sql, options);
  const start = new Date().toISOString();
  const pattern = new RegExp(`${marker} (aud_[a-f0-9-]{36}) (rev_[a-f0-9-]{36})`, "g");
  async function refused() {
    const { stdout } = await kubectl(stack, [
      "logs",
      "-n",
      stack.state.platformNamespace,
      "statefulset/postgres",
      "-c",
      "postgres",
      `--since-time=${start}`,
    ]);
    const ids = new Map<string, Set<string>>();
    for (const match of stdout.matchAll(pattern)) {
      const [, id, revisionId] = match;
      const values = ids.get(revisionId!) ?? new Set<string>();
      values.add(id!);
      ids.set(revisionId!, values);
    }
    return ids;
  }
  async function refuseRevision(revisionId: string) {
    // In one transaction, restore writes for this Agent's other revisions.
    // The predecessor still receives a real database error on every replay.
    await queryAudit(
      stack,
      { agent_id: agentId, revision_id: revisionId },
      `BEGIN;
       DROP TRIGGER ${marker} ON occ.audit_events;
       CREATE TRIGGER ${marker} BEFORE INSERT ON occ.audit_events FOR EACH ROW
         WHEN (NEW.kind = 'runtime_activity' AND NEW.resource_kind = 'agent'
           AND NEW.resource_id = :'agent_id'
           AND NEW.details->>'agentRevisionId' = :'revision_id')
         EXECUTE FUNCTION occ.${marker}();
       COMMIT;`,
    );
  }
  try {
    // Refuse runtime evidence for this Agent across revision cutovers. Other
    // control-plane writes and other Agents remain available during the outage.
    await query(`
      BEGIN;
      CREATE FUNCTION occ.${marker}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION '% % %', TG_NAME, NEW.id, NEW.details->>'agentRevisionId'; END;
      $$;
      CREATE TRIGGER ${marker} BEFORE INSERT ON occ.audit_events FOR EACH ROW
        WHEN (NEW.kind = 'runtime_activity' AND NEW.resource_kind = 'agent'
          AND NEW.resource_id = :'agent_id')
        EXECUTE FUNCTION occ.${marker}();
      COMMIT;
    `);
    return await exercise({ refused, refuseRevision });
  } finally {
    await query(
      `BEGIN; DROP TRIGGER IF EXISTS ${marker} ON occ.audit_events;
       DROP FUNCTION IF EXISTS occ.${marker}(); COMMIT;`,
      { signal: undefined },
    );
  }
}

export async function withRejectedAuditCredential<T>(
  stack: InstalledAuditStack,
  revisionId: string,
  exercise: () => Promise<T>,
) {
  // Replace the immutable grant in one statement. The worker still sees the
  // enrollment, but the listener rejects the Gateway's original credential.
  // Applying the same substitution twice restores the digest inside PostgreSQL.
  const swap = () =>
    queryRevision(
      stack,
      revisionId,
      `WITH prior AS (
        DELETE FROM occ.gateway_runtime_audit_grants
        WHERE revision_id = :'revision_id' RETURNING *
      )
      INSERT INTO occ.gateway_runtime_audit_grants
        (namespace_id, agent_id, revision_id, runtime_source, token_digest)
      SELECT namespace_id, agent_id, revision_id, runtime_source,
        translate(token_digest, '0123456789abcdef', 'fedcba9876543210') FROM prior
      RETURNING revision_id;`,
      { signal: undefined },
    );
  assert.equal(await swap(), revisionId);
  try {
    return await exercise();
  } finally {
    assert.equal(await swap(), revisionId);
  }
}

export async function expectPersistedRuntimeAudit(
  stack: InstalledAuditStack,
  revisionId: string,
  page: AgentAuditPage,
  options?: RunOptions,
) {
  const events = page.events.filter(
    (event) => event.event === "runtime_activity" && event.details.agentRevisionId === revisionId,
  );
  assert.ok(events.length > 0, `The audit API returned no runtime events for ${revisionId}.`);
  // Read from the installed database after the API read. Later arrivals can add rows.
  const rows = await queryRevision(stack, revisionId, `SELECT id ${runtimeRows};`, options);
  const persisted = new Set(rows.split("\n"));
  for (const { id } of events) {
    assert.ok(persisted.has(id), `PostgreSQL has no runtime event ${id} for ${revisionId}.`);
  }
}

export async function expectNoRuntimeAuditGrant(stack: InstalledAuditStack, revisionId: string) {
  const count = await queryRevision(
    stack,
    revisionId,
    "SELECT count(*) FROM occ.gateway_runtime_audit_grants WHERE revision_id = :'revision_id';",
  );
  assert.equal(count, "0", `The stopped revision ${revisionId} still has an audit credential.`);
}

export function runtimeAuditRowCount(stack: LocalSetup, revisionId: string) {
  return queryRevision(stack, revisionId, `SELECT count(*) ${runtimeRows};`);
}

export async function runtimeAuditIds(
  stack: InstalledAuditStack,
  revisionId: string,
  options?: RunOptions,
) {
  const rows = await queryRevision(
    stack,
    revisionId,
    `SELECT id ${runtimeRows} ORDER BY id;`,
    options,
  );
  return new Set(rows ? rows.split("\n") : []);
}

export async function apiProcess(
  stack: Pick<LocalSetup, "kubeconfig" | "context" | "state">,
  options?: RunOptions,
) {
  const { stdout } = await kubectl(
    stack,
    [
      "-n",
      stack.state.platformNamespace,
      "get",
      "pods",
      "-l",
      "app.kubernetes.io/instance=openclaw-enterprise,app.kubernetes.io/component=api",
      "-o",
      "json",
    ],
    options,
  );
  const ready = podList(stdout).filter(
    (pod) =>
      !pod.metadata.deletionTimestamp &&
      pod.status?.conditions?.some(({ type, status }) => type === "Ready" && status === "True"),
  );
  assert.equal(ready.length, 1, "the chart must have one ready API Pod");
  const api = ready[0]!;
  const container = api.status?.containerStatuses?.find(({ name }) => name === "api");
  assert.ok(api.metadata.uid && container?.containerID, "the API Pod must identify its process");
  return {
    podUid: api.metadata.uid,
    containerId: container.containerID,
    restartCount: container.restartCount,
  };
}

// Answer api.openai.com inside the cluster with the stand-in provider. Agent
// Pods reach it through their ordinary model egress NetworkPolicy and verify
// its certificate against the CA added to the runtime image. `providerImage`
// runs it: the runtime image, or the smoke's provider image (Node and `ws`).
export async function routeModelProvider(
  stack: LocalSetup,
  modelDirectory: string | undefined,
  providerImage: string | undefined,
  {
    journey = "PROBE_PUBLIC_READ_JOURNEY",
    cleanup = [],
    credentialLabels,
    auditFailures = false,
    slackStandIn = false,
  }: {
    journey?: string;
    cleanup?: (() => Promise<unknown>)[];
    credentialLabels?: { salt: string; hashes: Record<string, string> };
    auditFailures?: boolean;
    slackStandIn?: boolean;
  } = {},
) {
  await run("docker", ["network", "create", "--subnet", modelNetwork.subnet, modelNetwork.name]);
  cleanup.push(() => run("docker", ["network", "rm", modelNetwork.name]));
  // Fixed addresses: Docker would otherwise give the node the provider's address.
  await run("docker", [
    "network",
    "connect",
    "--ip",
    nodeModelAddress,
    modelNetwork.name,
    `k3d-${stack.state.cluster}-server-0`,
  ]);
  cleanup.push(() =>
    run("docker", [
      "network",
      "disconnect",
      modelNetwork.name,
      `k3d-${stack.state.cluster}-server-0`,
    ]),
  );
  const providerArgs = [
    "run",
    "--detach",
    "--name",
    modelContainer,
    "--network",
    modelNetwork.name,
    "--ip",
    modelAddress,
    "--sysctl",
    "net.ipv4.ip_unprivileged_port_start=0",
    "--volume",
    `${modelDirectory}:/fixture:ro`,
    "--env",
    "PROBE_ENDPOINT_MODE=answer",
    "--env",
    "PROBE_ENDPOINT_HOST=0.0.0.0",
    "--env",
    `PROBE_ENDPOINT_ECHO_PATTERN=${noncePattern}`,
    "--env",
    `${journey}=1`,
    ...(auditFailures ? ["--env", "PROBE_AUDIT_FAILURES=1"] : []),
    ...(slackStandIn ? ["--env", "PROBE_SLACK_STANDIN=1"] : []),
    // The stand-in can identify each caller without receiving its credential.
    ...(credentialLabels === undefined
      ? []
      : ["--env", "PROBE_ENDPOINT_CREDENTIAL_SALT", "--env", "PROBE_ENDPOINT_CREDENTIAL_HASHES"]),
    "--entrypoint",
    "node",
    providerImage as string,
    "/fixture/endpoint.mjs",
  ];
  const { stdout: containerId } = await run("docker", providerArgs, {
    env: {
      ...process.env,
      ...(credentialLabels === undefined
        ? {}
        : {
            PROBE_ENDPOINT_CREDENTIAL_SALT: credentialLabels.salt,
            PROBE_ENDPOINT_CREDENTIAL_HASHES: JSON.stringify(credentialLabels.hashes),
          }),
    },
  });
  cleanup.push(() => run("docker", ["rm", "--force", containerId.trim()]));
  await waitFor(
    "the stand-in provider to listen",
    async () => ({ done: (await modelEvents()).some(({ event }) => event === "listening") }),
    minute,
  );
  await configureModelProviderDNS({
    kubectl: (args: string[], options?: RunOptions) => kubectl(stack, args, options),
    waitFor,
    modelAddress,
    platformNamespace: stack.state.platformNamespace,
    serverFile: "oce-first-agent-smoke.server",
    additionalHosts: slackStandIn ? ["slack.com", "wss-primary.slack.com"] : [],
  });
}

interface ModelEvent {
  event?: string;
  attemptId?: string;
  status?: number;
  text?: string;
  caller?: string;
  transport?: string;
  method?: string;
  peer?: string;
}

export async function modelEvents(options?: RunOptions): Promise<ModelEvent[]> {
  const { stdout } = await run("docker", ["logs", modelContainer], options);
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => {
      const event: unknown = JSON.parse(line);
      return event as ModelEvent;
    });
}
