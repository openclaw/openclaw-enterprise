import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  mkdtemp,
  rm,
  symlink,
  writeFile,
  appendFile,
  chmod,
  mkdir,
  readFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { asRecord } from "../../packages/utils/src/index.ts";
import { decodeOtlpLogs } from "../helpers/production-observability-collector.ts";
import {
  workerForwardReadiness,
  workerObserverCollectorBinary,
  writeWorkerObserverExporter,
} from "../helpers/worker-termination-installed.ts";

type Terminated = {
  exitCode: number;
  reason?: string;
  containerID?: string;
  finishedAt?: string;
  message?: string;
  signal?: number;
};
type State = { running?: object; waiting?: { reason: string }; terminated?: Terminated };
type ContainerStatus = {
  name: string;
  restartCount: number;
  containerID?: string;
  imageID?: string;
  state: State;
  lastState?: State;
};
type Pod = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace: string; uid: string; labels: Record<string, string> };
  spec: object;
  status: { containerStatuses?: ContainerStatus[]; initContainerStatuses?: ContainerStatus[] };
};
async function exitCode(child: ChildProcess, event: "exit" | "close") {
  const [code]: unknown[] = await once(child, event);
  assert.ok(code === null || typeof code === "number");
  return code;
}

const canary = "PRIVATE_PAYLOAD_CANARY";
const oldID = `containerd://${"1".repeat(64)}`;
const secondID = `containerd://${"2".repeat(64)}`;
const replacementID = `containerd://${"3".repeat(64)}`;
const uid = "12345678-1234-1234-1234-123456789012";
function pod(count = 0, sidecar = false): Pod {
  const worker = {
    name: "worker",
    image: canary,
    env: [{ name: "PRIVATE", value: canary }],
    ...(sidecar ? { restartPolicy: "Always" } : {}),
  };
  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "openclaw-enterprise-worker-test",
      namespace: "oce-test",
      uid,
      labels: {
        "app.kubernetes.io/name": "openclaw-enterprise",
        "app.kubernetes.io/component": "worker",
        "app.kubernetes.io/instance": "test",
        private: canary,
      },
    },
    spec: {
      containers: sidecar ? [{ name: "broker" }] : [worker],
      initContainers: sidecar ? [worker] : [],
    },
    status: {
      [sidecar ? "initContainerStatuses" : "containerStatuses"]: [
        {
          name: "worker",
          restartCount: count,
          containerID: replacementID,
          imageID: canary,
          state: { running: {} },
        },
        {
          name: "broker",
          restartCount: 8,
          state: {
            terminated: {
              exitCode: 42,
              finishedAt: "2030-01-01T00:00:01Z",
              containerID: replacementID,
              reason: "Error",
              message: canary,
            },
          },
        },
      ],
    },
  };
}
function termination(value: Pod, code: number, id: string, at: string) {
  const statuses = value.status.containerStatuses ?? value.status.initContainerStatuses;
  statuses![0]!.lastState = {
    terminated: {
      exitCode: code,
      reason: "Error",
      containerID: id,
      finishedAt: at,
      message: canary,
    },
  };
  return value;
}

async function until(check: () => boolean | Promise<boolean>) {
  for (let n = 0; n < 200; n++) {
    if (await check()) {
      return;
    }
    await delay(25);
  }
  assert.fail("Timed out waiting for observable receiver output");
}

test("worker observer waits for a complete port-forward line on the selected local port", () => {
  const stdout = new PassThrough();
  const ready = workerForwardReadiness(stdout, 34567);
  // Probe between writes so a partial banner cannot start the exporter.
  stdout.write("warning: Forwarding from 127.0.0.1:34567 -> 4318\nForwar");
  assert.equal(ready(), false);
  stdout.write("ding from 127.0.0.1:34");
  assert.equal(ready(), false);
  stdout.write("567 -> 4318\r");
  assert.equal(ready(), false);
  stdout.end("\n");
  assert.equal(ready(), true);

  // A later matching line cannot repair a forward on the wrong port.
  const other = new PassThrough();
  const mismatched = workerForwardReadiness(other, 34567);
  other.write("Forwarding from 127.0.0.1:12345 -> 4318\n");
  other.end("Forwarding from 127.0.0.1:34567 -> 4318\n");
  assert.throws(mismatched, { message: "Unexpected local port" });
});

test(
  "worker observer retains distinct exits through kubectl and OTLP without Pod payloads",
  {
    timeout: 60_000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "oce-worker-observer-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    if (process.env.OCC_KUBECTL_BIN) {
      await symlink(process.env.OCC_KUBECTL_BIN, join(directory, "kubectl"));
    }
    const collectorBinary = await workerObserverCollectorBinary(directory);
    const batches: unknown[] = [];
    const records = () =>
      batches.flatMap((payload) => decodeOtlpLogs(payload).flatMap(({ records }) => records));
    const attrs = () =>
      records().map((record) =>
        Object.fromEntries(
          record.attributes.map(({ key, stringValue, intValue }) => [
            key,
            stringValue ?? Number(intValue),
          ]),
        ),
      );

    const receiver = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req as AsyncIterable<unknown>) {
        assert.ok(Buffer.isBuffer(chunk));
        body += chunk.toString();
      }
      const request: unknown = JSON.parse(body);
      batches.push(request);
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
    receiver.listen(0, "127.0.0.1");
    await once(receiver, "listening");
    t.after(() => receiver.close());
    const receiverAddress = receiver.address();
    assert.ok(receiverAddress && typeof receiverAddress !== "string");
    const receiverPort = receiverAddress.port;
    const endpoint = join(directory, "observations.jsonl");
    await writeFile(endpoint, "", { mode: 0o600 });
    const state = join(directory, "state");
    await mkdir(state, { mode: 0o700 });
    const config = await writeWorkerObserverExporter(directory, receiverPort);
    const startCollector = () =>
      spawn(
        collectorBinary,
        [
          "--config",
          "deploy/logging/worker-observer.yaml",
          "--config",
          "deploy/logging/exporter.yaml",
          "--config",
          config,
        ],
        {
          env: {
            HOME: directory,
            PATH: process.env.PATH,
            OCE_WORKER_STATE_DIR: state,
            OCE_WORKER_OBSERVATIONS_FILE: endpoint,
            OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: `http://127.0.0.1:${receiverPort}/v1/logs`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    let collector = startCollector();
    let collectorErrors = "";
    collector.stderr.on("data", (chunk: unknown) => {
      assert.ok(Buffer.isBuffer(chunk));
      collectorErrors += chunk.toString();
    });
    t.after(() => {
      collector.kill();
      if (collectorErrors) {
        t.diagnostic(collectorErrors);
      }
    });
    const active: { watch?: ServerResponse } = {};
    const requests: URL[] = [];
    let denyApi = false;
    const api = createServer((req, res) => {
      const url = new URL(req.url!, "http://127.0.0.1");
      requests.push(url);
      res.setHeader("content-type", "application/json");
      if (denyApi) {
        res.writeHead(403);
        res.end(JSON.stringify({ kind: "Status", code: 403, reason: "Forbidden" }));
        return;
      }
      if (url.searchParams.get("watch") === "true") {
        active.watch = res;
        res.flushHeaders();
      } else {
        const unavailable = pod();
        unavailable.metadata.uid = "22345678-1234-1234-1234-123456789012";
        unavailable.status = {};
        res.end(
          JSON.stringify({
            apiVersion: "v1",
            kind: "PodList",
            metadata: { resourceVersion: "opaque-10" },
            items: [(({ apiVersion, kind, ...item }) => item)(pod()), unavailable],
          }),
        );
      }
    });
    api.listen(0, "127.0.0.1");
    await once(api, "listening");
    t.after(() => {
      active.watch?.destroy();
      api.close();
    });
    const apiAddress = api.address();
    assert.ok(apiAddress && typeof apiAddress !== "string");
    const kubeconfig = join(directory, "kubeconfig");
    await writeFile(
      kubeconfig,
      JSON.stringify({
        apiVersion: "v1",
        kind: "Config",
        clusters: [
          {
            name: "fake",
            cluster: { server: `http://127.0.0.1:${apiAddress.port}` },
          },
        ],
        contexts: [{ name: "fixture", context: { cluster: "fake", user: "none" } }],
        users: [{ name: "none", user: {} }],
      }),
    );
    // Every observer subprocess uses only this synthetic, credential-free context.
    const observerEnv = {
      HOME: directory,
      PATH: `${directory}:${process.env.PATH}`,
      KUBECONFIG: kubeconfig,
    };
    const child = spawn(
      process.execPath,
      ["scripts/observe-worker-terminations.ts", "fixture", "oce-test", "test", endpoint],
      {
        env: observerEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const exited = exitCode(child, "exit");
    let output = "";
    child.stdout.on("data", (chunk: unknown) => {
      assert.ok(Buffer.isBuffer(chunk));
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: unknown) => {
      assert.ok(Buffer.isBuffer(chunk));
      output += chunk.toString();
    });
    t.after(() => {
      child.kill();
    });
    await until(() => {
      assert.equal(child.exitCode, null, output);
      return Boolean(active.watch);
    });
    await until(() => attrs().some((r) => r["oce.observation.state"] === "baseline"));
    const emit = (value: object, type = "MODIFIED") => {
      assert.ok(active.watch);
      return active.watch.write(`${JSON.stringify({ type, object: value })}\n`);
    };
    const first = termination(pod(1), 139, oldID, "2030-01-01T00:00:01Z");
    first.status.containerStatuses![0]!.lastState!.terminated!.reason = "UnknownAlphabeticReason";
    // During backoff kubelet can move the just-exited container to lastState
    // before a replacement exists. The first exit must survive even if the Pod
    // disappears before its restart count advances.
    const waiting = structuredClone(first);
    const waitingWorker = waiting.status.containerStatuses![0]!;
    waitingWorker.restartCount = 0;
    waitingWorker.containerID = oldID;
    waitingWorker.state = { waiting: { reason: "CrashLoopBackOff" } };
    emit(waiting);
    await until(() => attrs().some((r) => r["oce.termination.container_id"] === oldID));
    emit(first);
    emit(first);
    emit(termination(pod(2), 137, secondID, "2030-01-01T00:00:02.123456789Z"));
    const init = termination(pod(1, true), 139, oldID, "2030-01-01T00:00:01Z");
    init.metadata.uid = "32345678-1234-1234-1234-123456789012";
    init.status.initContainerStatuses![0]!.lastState!.terminated!.signal = 11;
    emit(init);
    const initSecond = termination(pod(2, true), 137, secondID, "2030-01-01T00:00:02.123456789Z");
    initSecond.metadata.uid = init.metadata.uid;
    emit(initSecond);
    // These invalid scopes come from a deliberately overinclusive fake API; the
    // observer must defend its output boundary as well as selecting on the wire.
    for (const [field, val] of [
      ["app.kubernetes.io/component", "api"],
      ["app.kubernetes.io/instance", "other"],
    ]) {
      const wrong = structuredClone(first);
      wrong.metadata.uid = "42345678-1234-1234-1234-123456789012";
      wrong.metadata.labels[field!] = val!;
      emit(wrong);
    }
    const wrongNamespace = structuredClone(first);
    wrongNamespace.metadata.uid = "52345678-1234-1234-1234-123456789012";
    wrongNamespace.metadata.namespace = "other";
    emit(wrongNamespace);
    emit(termination(pod(5), 0, oldID, "2030-01-01T00:00:03Z"));
    await until(() => attrs().some((r) => r["oce.observation.missing_terminations_min"] === 2));
    const exits = attrs().filter((r) => r["event.name"] === "worker.termination.observed");
    assert.deepEqual(
      exits.map((r) => r["oce.termination.exit_code"]),
      [139, 137, 139, 137, 0],
    );
    assert.deepEqual(
      exits.slice(0, 2).map((r) => r["oce.termination.container_id"]),
      [oldID, secondID],
    );
    assert.equal(exits[0]!["oce.termination.signal"], undefined);
    assert.equal(exits[1]!["oce.termination.reason"], "Error");
    assert.equal(exits[2]!["oce.container.kind"], "restartable-init");
    assert.equal(exits[2]!["oce.termination.signal"], 11);
    assert.ok(attrs().some((r) => r["oce.observation.state"] === "unavailable"));
    assert.ok(
      attrs().some(
        (r) => r["oce.observation.state"] === "baseline" && r["k8s.container.restart_count"] === 0,
      ),
    );
    assert.equal(new Set(exits.map((r) => r["oce.observation.id"])).size, 5);
    const current = pod(5);
    current.status.containerStatuses![0]!.state = {
      terminated: { exitCode: 137, finishedAt: "2030-01-01T00:00:04Z", reason: "Error" },
    };
    emit(current);
    const restarted = pod(6);
    restarted.status.containerStatuses![0]!.lastState = current.status.containerStatuses![0]!.state;
    emit(restarted);
    const absent = pod();
    absent.status = {};
    emit(absent);
    emit(absent);
    emit(pod(6));
    emit(pod(0));
    const missing = pod(3);
    emit(missing);
    await until(() => attrs().some((r) => r["oce.observation.missing_terminations_min"] === 3));
    assert.equal(
      attrs().filter((r) => r["event.name"] === "worker.termination.observed").length,
      6,
    );
    assert.ok(attrs().some((r) => r["oce.observation.state"] === "counter-reset"));
    assert.deepEqual(
      attrs()
        .filter((r) => r["k8s.pod.uid"] === uid && r["k8s.container.restart_count"] === 6)
        .map((r) => r["oce.observation.missing_terminations_min"]),
      [0, 0],
    );
    assert.equal(
      attrs().filter(
        (r) => r["k8s.pod.uid"] === uid && r["oce.observation.state"] === "unavailable",
      ).length,
      1,
    );
    assert.equal(exits[0]!["oce.termination.reason"], undefined);
    const unbound = attrs().find(
      (r) => r["oce.termination.finished_at"] === "2030-01-01T00:00:04Z",
    );
    assert.equal(unbound!["oce.termination.container_id"], undefined);
    const allowed = new Set([
      "event.name",
      "k8s.namespace.name",
      "k8s.pod.name",
      "k8s.pod.uid",
      "k8s.container.name",
      "oce.container.kind",
      "oce.restart.incarnation",
      "oce.termination.exit_code",
      "oce.termination.finished_at",
      "oce.termination.container_id",
      "oce.termination.reason",
      "oce.termination.signal",
      "oce.observation.id",
      "oce.observation.state",
      "k8s.container.restart_count",
      "oce.observation.missing_terminations_min",
    ]);
    for (const record of attrs()) {
      for (const key of Object.keys(record)) {
        assert.ok(allowed.has(key), key);
      }
    }
    for (const forbidden of [canary, replacementID, "SIGSEGV", "OOM"]) {
      assert.ok(!JSON.stringify(batches).includes(forbidden), forbidden);
    }
    assert.equal(requests.length, 2);
    for (const req of requests) {
      assert.equal(req.pathname, "/api/v1/namespaces/oce-test/pods");
      assert.equal(
        req.searchParams.get("labelSelector"),
        "app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/instance=test,app.kubernetes.io/component=worker",
      );
    }
    assert.equal(requests[1]!.searchParams.get("resourceVersion"), "opaque-10");
    // A compacted watch is a coverage break, never a healthy silent observer.
    emit({ kind: "Status", code: 410, message: canary }, "ERROR");
    assert.equal(await exited, 1);
    assert.match(output, /coverage is incomplete/);
    assert.ok(!output.includes(canary));
    assert.equal(collector.exitCode, null, collectorErrors);
    // A separate file is not an input, even with a valid envelope. Within the
    // selected file, reject other streams/bodies and project typed fields only.
    const lines = (await readFile(endpoint, "utf8"))
      .trim()
      .split("\n")
      .map((line) => {
        const parsed: unknown = JSON.parse(line);
        const record = asRecord(parsed);
        assert.ok(record);
        return record;
      });
    assert.ok(!JSON.stringify(lines).includes("UnknownAlphabeticReason"));
    const valid = lines.find((line) => line.event === "worker.termination.observed");
    const fields = asRecord(valid?.fields);
    assert.ok(valid && fields);
    await writeFile(join(directory, "untrusted.jsonl"), JSON.stringify(valid) + "\n");
    const bad = [
      { ...valid, stream: canary },
      { ...valid, event: canary },
      { ...valid, body: canary },
      { ...valid, resource: { attributes: { secret: canary } }, scope: { name: canary } },
      { ...valid, fields: { ...fields, "oce.observation.id": { secret: canary } } },
      { ...valid, fields: { ...fields, "oce.termination.exit_code": "139" } },
      { ...valid, fields: { ...fields, "oce.termination.exit_code": 139.5 } },
    ];
    await appendFile(endpoint, bad.map((line) => JSON.stringify(line)).join("\n") + "\n");
    await appendFile(
      endpoint,
      JSON.stringify({
        ...valid,
        fields: {
          ...fields,
          extra: { secret: canary },
          resource: { secret: canary },
          scope: { name: canary },
          "oce.termination.reason": "UnknownAlphabeticReason",
          "oce.termination.signal": { secret: canary },
        },
      }) + "\n",
    );
    await appendFile(endpoint, `{invalid-json-${canary}\n`);
    await until(() => records().length === lines.length + 1);
    await delay(500);
    assert.equal(records().length, lines.length + 1);
    assert.ok(!JSON.stringify(batches).includes(canary));
    assert.ok(!JSON.stringify(batches).includes("UnknownAlphabeticReason"));
    assert.equal(attrs().at(-1)!["oce.termination.reason"], undefined);
    assert.ok(!collectorErrors.includes(canary));
    // Persistent offsets and queue state are reused across an actual restart.
    const stopped = exitCode(collector, "exit");
    collector.kill();
    await stopped;
    const retainedCount = records().length;
    collector = startCollector();
    collector.stderr.on("data", (chunk: unknown) => {
      assert.ok(Buffer.isBuffer(chunk));
      collectorErrors += chunk.toString();
    });
    await delay(500);
    const restartObservationID = "f".repeat(64);
    await appendFile(
      endpoint,
      JSON.stringify({
        ...valid,
        fields: { ...fields, "oce.observation.id": restartObservationID },
      }) + "\n",
    );
    await until(() => records().length > retainedCount);
    await delay(300);
    assert.deepEqual(
      attrs()
        .slice(retainedCount)
        .map((record) => ({ event: record["event.name"], id: record["oce.observation.id"] })),
      [{ event: "worker.termination.observed", id: restartObservationID }],
    );
    assert.equal(collector.exitCode, null, collectorErrors);
    // Reject non-private directory permissions before any API request. If this
    // guard regresses, the fixture refuses requests so the child cannot hang.
    denyApi = true;
    const requestsBeforeDenial = requests.length;
    await chmod(directory, 0o755);
    const denied = spawn(
      process.execPath,
      ["scripts/observe-worker-terminations.ts", "fixture", "oce-test", "test", endpoint],
      { env: observerEnv, stdio: ["ignore", "ignore", "pipe"] },
    );
    t.after(() => denied.kill());
    let deniedStderr = "";
    denied.stderr.on("data", (chunk: unknown) => {
      assert.ok(Buffer.isBuffer(chunk));
      deniedStderr += chunk.toString();
    });
    assert.equal(await exitCode(denied, "close"), 1);
    assert.equal(
      requests.length - requestsBeforeDenial,
      0,
      "private-directory refusal must precede Kubernetes access",
    );
    assert.match(
      deniedStderr,
      /^Worker observation stopped \(private-directory\); coverage is incomplete\./,
    );
    await chmod(directory, 0o700);
    if (process.env.OCC_TEST_WORKER_OBSERVATION_EVIDENCE) {
      await writeFile(
        process.env.OCC_TEST_WORKER_OBSERVATION_EVIDENCE,
        JSON.stringify(
          {
            requests: requests.map(String),
            batches,
            records: records().map(({ raw }) => raw),
            output,
            privateDirectory: {
              stderr: deniedStderr,
              requests: requests.length - requestsBeforeDenial,
            },
          },
          null,
          2,
        ),
        { mode: 0o600, flag: "wx" },
      );
    }
  },
);
