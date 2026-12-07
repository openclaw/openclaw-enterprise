import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { setImmediate as drainTurn } from "node:timers/promises";
import { connect as connectTls } from "node:tls";
import { fileURLToPath } from "node:url";

import { GATEWAY_STOP_TIMEOUT_MS } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import {
  STOP_PHASE_TIMEOUT_MS,
  agentStopDiagnostic,
  assertChatReply,
  clusterEventLines,
  createApi,
  createStepRecorder,
  observeAgentStop,
  smokeSlotNames,
  stoppedGatewaySummary,
  waitFor,
  watchCluster,
} from "../../scripts/ci/first-agent-smoke.ts";
import { diagnostics } from "../../scripts/ci/first-agent-smoke/reader.ts";
import {
  AGENT_AUDIT_PROJECTION_VERSION,
  type AgentAuditPage,
} from "../../packages/contracts/src/index.ts";
import {
  assertAgentToolAudit,
  readyGateway,
  waitForDeployment,
} from "../../scripts/ci/first-agent-smoke/agents.ts";
import {
  deployInitialChannelPair,
  startChannelProxies,
} from "../../scripts/ci/first-agent-smoke/channel-proxy.ts";
import {
  channelProxyDeploymentStep,
  waitForChannelProxyReadiness,
  type ChannelProxyDeployment,
} from "../../scripts/ci/first-agent-smoke/process.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { withEnvironment } from "../helpers/environment.ts";
import { commandCalls, commandPath, writeCommand } from "../helpers/fake-commands.ts";
import { listen } from "../helpers/listen.ts";
import { waitUntil, within } from "../helpers/wait-for.ts";
import {
  registerGitExpiryCase,
  registerInstalledGitTransportCase,
} from "./first-agent-smoke-git-cases.ts";
import { registerImageCases } from "./first-agent-smoke-image-cases.ts";
import { registerWorkspaceReadCases } from "./first-agent-smoke-workspace-cases.ts";

const revision = "rev_00000000-0000-4000-8000-000000000001";
const chatNonce = "OCE_SMOKE_00000000-0000-4000-8000-000000000001";
const validChatReply = { status: 200, role: "assistant", content: chatNonce };

test("async smoke requires one observed native attempt and its completion for the read", async () => {
  const occurredAt = "2026-01-01T00:00:00.000000Z";
  const common = () =>
    ({
      id: `aud_${randomUUID()}`,
      event: "runtime_activity",
      occurredAt,
      outcome: "success",
    }) as const;
  const turn = {
    runtimeSource: "openclaw",
    agentRevisionId: revision,
    sessionId: "session",
    turnId: "turn",
  } as const;
  const tool = { ...turn, toolName: "read", toolCallId: "call" };
  const attempt = (attemptId: string): AgentAuditPage["events"] => [
    {
      ...common(),
      action: "openclaw.runtime.tool_attempt.started",
      details: { ...tool, observedBy: "runtime", attemptId },
    },
    {
      ...common(),
      action: "openclaw.runtime.tool_attempt.completed",
      details: { ...tool, observedBy: "runtime", attemptId, outcome: "succeeded" },
    },
  ];
  const page: AgentAuditPage = {
    projectionVersion: AGENT_AUDIT_PROJECTION_VERSION,
    window: { start: "2025-12-31T00:00:00.001Z", end: "2026-01-01T00:00:00.001Z" },
    nextCursor: null,
    events: [
      {
        ...common(),
        action: "openclaw.runtime.tool_call.requested",
        details: { ...tool, observedBy: "gateway_hook" },
      },
      ...attempt("one"),
      {
        ...common(),
        action: "openclaw.runtime.turn.completed",
        details: { ...turn, outcome: "succeeded", messageLink: "unknown" },
      },
    ],
  };
  const check = () =>
    assertAgentToolAudit(async () => page, {
      label: "read",
      revisionId: revision,
      runtimeSource: "openclaw",
      toolName: "read",
      previousIds: new Set(),
      expected: "async-success",
    });
  await check();
  page.events.push(...attempt("two"));
  await assert.rejects(check(), /one observed native attempt/);
});

test("smoke timing records overlapping admissions on one elapsed timeline", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = 1000;
  const recorder = createStepRecorder(() => clock);
  const embedded = Promise.withResolvers();
  const codex = Promise.withResolvers();
  const control = Promise.withResolvers();
  const started: string[] = [];
  const admission = recorder.initialAdmissions({
    embedded: () => {
      started.push("embedded");
      clock += 2;
      return embedded.promise;
    },
    codex: () => {
      started.push("codex");
      clock += 3;
      return codex.promise;
    },
    control: () => {
      started.push("control");
      return control.promise;
    },
  });
  assert.deepEqual(started, ["embedded", "codex", "control"]);

  clock = 1010;
  control.resolve("control");
  await Promise.resolve();
  clock = 1020;
  embedded.resolve("embedded");
  await Promise.resolve();
  clock = 1030;
  codex.resolve("codex");
  assert.deepEqual(await admission, ["embedded", "codex", "control"]);

  await recorder.writeTimingReport(directory);
  const report: unknown = JSON.parse(
    await readFile(join(directory, "first-agent-smoke-timing-v2.json"), "utf8"),
  );
  assert.deepEqual(report, {
    version: 2,
    rows: [
      {
        phase: "admit-reader-control",
        parent: "initial-admissions",
        startMs: 5,
        endMs: 10,
        status: "ok",
      },
      {
        phase: "admit-embedded",
        parent: "initial-admissions",
        startMs: 0,
        endMs: 20,
        status: "ok",
      },
      { phase: "admit-codex", parent: "initial-admissions", startMs: 2, endMs: 30, status: "ok" },
      { phase: "initial-admissions", parent: null, startMs: 0, endMs: 30, status: "ok" },
    ],
  });
});

test("smoke timing retains failure and omits pending branches and free-form data", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = 20;
  const recorder = createStepRecorder(() => clock);
  const pending = Promise.withResolvers<void>();
  const failed = Promise.withResolvers();
  const error = new Error("unpublished diagnostic sentinel");
  await recorder.step("free-form timing sentinel", () => "operation result sentinel");
  const admission = recorder.initialAdmissions({
    embedded: () => pending.promise,
    codex: () => failed.promise,
    control: () => pending.promise,
  });
  clock = 28;
  failed.reject(error);
  await assert.rejects(admission, (rejection) => rejection === error);

  await recorder.writeTimingReport(directory);
  const report: unknown = JSON.parse(
    await readFile(join(directory, "first-agent-smoke-timing-v2.json"), "utf8"),
  );
  assert.deepEqual(report, {
    version: 2,
    rows: [
      {
        phase: "admit-codex",
        parent: "initial-admissions",
        startMs: 0,
        endMs: 8,
        status: "failed",
      },
      { phase: "initial-admissions", parent: null, startMs: 0, endMs: 8, status: "failed" },
    ],
  });
  pending.resolve();
});

test("smoke timing records overlapping proxy readiness on one elapsed timeline", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "first-agent-smoke-timing-v2.json");
  let clock = 1000;
  const { smokeStep, writeTimingReport } = createStepRecorder(() => clock);
  const envoyReady = Promise.withResolvers<void>();
  const hostReady = Promise.withResolvers<void>();
  const hostStarted = Promise.withResolvers<void>();

  const proxy = smokeStep("controlled-channel-proxy", async () => {
    clock += 3;
    await smokeStep("channel-proxy-helm-wait", () => {
      clock += 2;
    });
    const envoyTrust = smokeStep("channel-proxy-envoy-trust-rollout", () => envoyReady.promise);
    const apiReady = async () => {
      await smokeStep("channel-proxy-api-rollout", () => {
        clock += 4;
      });
      await smokeStep("channel-proxy-host-route-readiness", () => {
        hostStarted.resolve();
        return hostReady.promise;
      });
    };
    await waitForChannelProxyReadiness(envoyTrust, apiReady());
    clock += 8;
    return "proxy proof result";
  });
  await hostStarted.promise;
  clock += 6;
  hostReady.resolve();
  await drainTurn();
  const completed = [
    { phase: "channel-proxy-helm-wait", startMs: 3, endMs: 5 },
    { phase: "channel-proxy-api-rollout", startMs: 5, endMs: 9 },
    { phase: "channel-proxy-host-route-readiness", startMs: 9, endMs: 15 },
  ].map((row) => ({ ...row, parent: "controlled-channel-proxy", status: "ok" }));
  await writeTimingReport(directory);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { version: 2, rows: completed });

  clock += 37;
  envoyReady.resolve();
  assert.equal(await proxy, "proxy proof result");
  await writeTimingReport(directory);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    version: 2,
    rows: [
      ...completed,
      {
        phase: "channel-proxy-envoy-trust-rollout",
        parent: "controlled-channel-proxy",
        startMs: 5,
        endMs: 52,
        status: "ok",
      },
      { phase: "controlled-channel-proxy", parent: null, startMs: 0, endMs: 60, status: "ok" },
    ],
  });
});

test("channel proxies bind only the advertised IPv4 address and refuse a wildcard", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "channel-proxies-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tls = await selfSigned(directory);
  const start = async (address: string) => {
    const proxies = await startChannelProxies(address, tls, tls);
    for (const proxy of proxies) {
      t.after(proxy.close);
    }
    return proxies;
  };

  const host = "127.0.0.1";
  const proxies = await start(host);
  for (const proxy of proxies) {
    assert.equal(proxy.address, host);
    const secure = proxy !== proxies[0];
    assert.equal(proxy.url, `${secure ? "https" : "http"}://${host}:${proxy.port}`);
    const socket = secure
      ? connectTls({ host, port: proxy.port, ca: tls.cert })
      : connect(proxy.port, host);
    try {
      socket.write("CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n");
      assert.match(await within(text(socket), "receive proxy refusal", 3_000), /^HTTP\/1\.1 407 /);
    } finally {
      socket.destroy();
    }
  }
  await assert.rejects(start("0.0.0.0"), /local IPv4 gateway/);

  const https = proxies[1];
  await waitUntil("previous CONNECT to close", () => https.active() === 0);
  const pending = connect(https.port, host);
  try {
    await once(pending, "connect");
    await waitUntil("pending TLS handshake", () => https.active() === 1);
    const closed = once(pending, "close");
    https.reject();
    await within(closed, "disconnect before TLS handshake");
  } finally {
    pending.destroy();
  }
});

test("channel proxy readiness waits for both branches before handoff or failure", async () => {
  const envoyError = new Error("Envoy trust rollout failed");
  const apiError = new Error("API readiness failed");
  const cases: { first: "envoy" | "api"; envoyFailure?: Error; apiFailure?: Error }[] = [
    { first: "envoy" },
    { first: "api" },
    { first: "envoy", envoyFailure: envoyError },
    { first: "api", apiFailure: apiError },
    { first: "api", apiFailure: apiError, envoyFailure: envoyError },
  ];
  for (const { first, envoyFailure, apiFailure } of cases) {
    const envoy = Promise.withResolvers<void>();
    const api = Promise.withResolvers<void>();
    const completeEnvoy = () => (envoyFailure ? envoy.reject(envoyFailure) : envoy.resolve());
    const completeApi = () => (apiFailure ? api.reject(apiFailure) : api.resolve());
    const handoff = Symbol("readiness handoff");
    let outcome: unknown;
    const done = waitForChannelProxyReadiness(envoy.promise, api.promise).then(
      () => {
        outcome = handoff;
      },
      (error: unknown) => {
        outcome = error;
      },
    );
    const [completeFirst, completeSecond] =
      first === "envoy" ? [completeEnvoy, completeApi] : [completeApi, completeEnvoy];
    completeFirst();
    await drainTurn();
    assert.equal(outcome, undefined, `${first} settled while its sibling was pending`);
    completeSecond();
    await done;
    assert.equal(outcome, envoyFailure ?? apiFailure ?? handoff);
  }
});

test("smoke timing isolates channel proxy deployments from subsequent checks", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = 1000;
  const { smokeStep, writeTimingReport } = createStepRecorder(() => clock);
  const peer = Promise.withResolvers<string>();
  const parent = "controlled-channel-proxy";
  const proxy = smokeStep(parent, async () => {
    clock += 3;
    const revisions = await deployInitialChannelPair(smokeStep, ["a", "b"], async (side) =>
      side === "a" ? peer.promise : "revision-b",
    );
    assert.deepEqual(revisions, ["revision-a", "revision-b"]);
    // Advance time between waits to model follow-up checks owned by the parent.
    clock += 5;
    await smokeStep("channel-proxy-move-deploy", () => {
      clock += 11;
    });
    clock += 7;
    await smokeStep("channel-proxy-clear-deploy", () => {
      clock += 13;
    });
    clock += 3;
    await smokeStep("channel-proxy-tls-control-deploy", () => {
      clock += 17;
    });
    clock += 2;
  });
  // Only the slower peer holds the initial deployment open during this delay.
  clock += 47;
  peer.resolve("revision-a");
  await proxy;
  await writeTimingReport(directory);
  assert.deepEqual(
    JSON.parse(await readFile(join(directory, "first-agent-smoke-timing-v2.json"), "utf8")),
    {
      version: 2,
      rows: [
        {
          phase: "channel-proxy-initial-deploy",
          parent,
          startMs: 3,
          endMs: 50,
          status: "ok",
        },
        {
          phase: "channel-proxy-move-deploy",
          parent,
          startMs: 55,
          endMs: 66,
          status: "ok",
        },
        {
          phase: "channel-proxy-clear-deploy",
          parent,
          startMs: 73,
          endMs: 86,
          status: "ok",
        },
        {
          phase: "channel-proxy-tls-control-deploy",
          parent,
          startMs: 89,
          endMs: 106,
          status: "ok",
        },
        { phase: parent, parent: null, startMs: 0, endMs: 108, status: "ok" },
      ],
    },
  );
});

test("initial deployment timing stays open until the peer finishes verification", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let clock = 0;
  const { smokeStep, writeTimingReport } = createStepRecorder(() => clock);
  const failure = new Error("private deployment diagnostic");
  const first = Promise.withResolvers<void>();
  const verify = Promise.withResolvers<void>();
  const parent = "channel-proxy-initial-deploy";
  let settled = false;
  const deployment = deployInitialChannelPair(smokeStep, ["a", "b"], async (side, context) => {
    assert.equal(context, `${parent}-${side}`);
    const measure = channelProxyDeploymentStep({ smokeStep, context });
    if (side === "a") {
      return measure("submit", () => first.promise);
    }
    await measure("submit", async () => "private peer revision");
    await measure("wait", async () => {});
    await measure("verify", () => verify.promise);
  }).finally(() => {
    settled = true;
  });
  const rejected = assert.rejects(deployment, (error) => error === failure);
  try {
    await drainTurn();
    clock = 12;
    first.reject(failure);
    await drainTurn();
    assert.equal(settled, false, "cleanup must wait for the pending verification");
    clock = 19;
    verify.resolve();
    await rejected;
    await writeTimingReport(directory);
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "first-agent-smoke-timing-v2.json"), "utf8")),
      {
        version: 2,
        rows: [
          { phase: `${parent}-b-submit`, parent, endMs: 0, status: "ok" },
          { phase: `${parent}-b-wait`, parent, endMs: 0, status: "ok" },
          { phase: `${parent}-a-submit`, parent, endMs: 12, status: "failed" },
          { phase: `${parent}-b-verify`, parent, endMs: 19, status: "ok" },
          { phase: parent, parent: "controlled-channel-proxy", endMs: 19, status: "failed" },
        ].map((row) => ({ ...row, startMs: 0 })),
      },
    );
  } finally {
    first.reject(failure);
    verify.resolve();
    await deployment.catch(() => {});
  }
});

test("a failed B stops further A polls without replacing the first rejection", async () => {
  const reads: string[] = [];
  let peer: Promise<unknown> | undefined;
  const firstPoll = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<void>();
  const signals: (AbortSignal | undefined)[] = [];
  const { smokeStep } = createStepRecorder();
  const deployment = deployInitialChannelPair(
    smokeStep,
    ["a", "b"],
    async (side, _context, stopPolling) => {
      if (side === "b") {
        return failure.promise;
      }
      peer = waitForDeployment(
        {
          namespaceId: "smoke",
          async api(method, path, _body, options) {
            reads.push(`${method} ${path}`);
            if (reads.length > 2) {
              throw new Error("unexpected extra deployment poll");
            }
            signals.push(options?.signal);
            await firstPoll.promise;
            return {};
          },
        },
        "embedded",
        revision,
        "embedded",
        { ...virtualClock(), stopPolling },
      );
      return peer;
    },
  );
  const outcome = Promise.allSettled([deployment]);
  try {
    failure.reject();
    await drainTurn();
  } finally {
    firstPoll.resolve();
  }
  assert.deepEqual(await outcome, [{ status: "rejected", reason: undefined }]);
  assert.ok(peer);
  await assert.rejects(peer, { name: "AbortError" });
  assert.deepEqual(reads, pairedReads);
  assert.deepEqual(signals, [undefined, undefined], "keep the API client's own timeout");
});

test("smoke timing preserves a rejected proxy wait and omits unreached waits", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-timing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [phase, nextPhase] of [
    ["channel-proxy-helm-wait", "channel-proxy-envoy-trust-rollout"],
    ["channel-proxy-move-deploy", "channel-proxy-clear-deploy"],
  ] as const) {
    let clock = 200;
    const { smokeStep, writeTimingReport } = createStepRecorder(() => clock);
    const error = new Error("unpublished proxy wait failure");
    const proxy = smokeStep("controlled-channel-proxy", async () => {
      await smokeStep(phase, async () => {
        clock += 12;
        throw error;
      });
      await smokeStep(nextPhase, () => assert.fail("a subsequent wait ran"));
    });
    await assert.rejects(proxy, (rejection) => rejection === error);
    await writeTimingReport(directory);
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "first-agent-smoke-timing-v2.json"), "utf8")),
      {
        version: 2,
        rows: [
          { phase, parent: "controlled-channel-proxy", startMs: 0, endMs: 12, status: "failed" },
          {
            phase: "controlled-channel-proxy",
            parent: null,
            startMs: 0,
            endMs: 12,
            status: "failed",
          },
        ],
      },
    );
  }
});

test("channel proxy waits for both signals in one poll and reports each first observation once", async (t) => {
  const base = "/namespaces/fixture/agents/agent";
  const deployment = `${base}/deployments/${revision}`;
  const context = "channel-proxy-move-deploy-a";
  const previous = "rev_00000000-0000-4000-8000-000000000002";
  const incomplete = {
    lastAttempt: {
      at: "2026-03-02T07:00:00.000Z",
      code: "REVISION_INCOMPLETE",
      message: "private diagnostic sentinel",
    },
    nextAttemptAt: null,
  };
  const unschedulable = {
    lastAttempt: {
      at: "2026-03-02T06:59:58.000Z",
      code: "REVISION_UNSCHEDULABLE",
      message: "Waiting for capacity",
    },
    nextAttemptAt: null,
  };
  const yielded = {
    lastAttempt: {
      at: "2026-03-02T07:00:00.000Z",
      code: "PREDECESSOR_STOP_YIELDED",
      message: "Waiting for the previous version's gateway",
    },
  };
  const retryQueued = { ...yielded, nextAttemptAt: "2026-03-02T07:00:06.000Z" };
  const cases = [
    {
      // The active pointer can advance while the work is still running.
      samples: [
        { status: "running", active: previous, progress: unschedulable },
        { status: "running", active: previous, progress: incomplete },
        { status: "running", active: revision, progress: incomplete },
        { status: "succeeded", active: revision, progress: null },
      ],
      observations: [
        "REVISION_INCOMPLETE elapsedMs=2000",
        "active-revision elapsedMs=4000",
        "deployment-succeeded elapsedMs=6000",
      ],
    },
    {
      // The first Agent snapshot predates activation, while the paired deployment read sees success.
      samples: [
        { status: "succeeded", active: previous, progress: null },
        { status: "succeeded", active: revision, progress: null },
      ],
      observations: ["deployment-succeeded elapsedMs=0", "active-revision elapsedMs=2000"],
    },
    {
      // Public status stays running across the retry claim. An omitted timestamp field
      // gives no evidence about the work row, even with the same previous attempt.
      samples: [
        { status: "running", active: previous, progress: retryQueued },
        { status: "running", active: previous, progress: yielded },
        { status: "running", active: previous, progress: retryQueued },
        { status: "running", active: previous, progress: { ...yielded, nextAttemptAt: null } },
        { status: "succeeded", active: revision, progress: null },
      ],
      observations: [
        "PREDECESSOR_STOP_YIELDED elapsedMs=0",
        "predecessor-stop-retry-queued elapsedMs=0",
        "predecessor-stop-retry-claimed elapsedMs=6000",
        "active-revision elapsedMs=8000",
        "deployment-succeeded elapsedMs=8000",
      ],
    },
  ];
  for (const { samples, observations } of cases) {
    const reads: string[] = [];
    // Let Node write its binary test results through the same stream.
    const output = t.mock.method(process.stdout, "write");
    let poll = 0;
    await waitForDeployment(
      {
        namespaceId: "fixture",
        api: async (method, path) => {
          reads.push(`${method} ${path}`);
          const sample = samples[poll];
          assert.ok(sample, "unexpected extra poll");
          if (path === deployment) {
            if (sample.status === "succeeded" && sample.active === previous) {
              await drainTurn();
              assert.equal(poll, 1, "the first Agent snapshot must precede deployment success");
            }
            return { status: sample.status, progress: sample.progress };
          }
          assert.equal(path, base);
          poll++;
          return { activeRevisionId: sample.active };
        },
      },
      "agent",
      revision,
      "private label",
      { ...virtualClock(), context },
    );
    output.mock.restore();
    const lines = output.mock.calls
      .map((call) => call.arguments[0])
      .filter((chunk) => typeof chunk === "string");
    assert.deepEqual(
      reads,
      samples.flatMap(() => [`GET ${deployment}`, `GET ${base}`]),
    );
    assert.deepEqual(
      lines,
      observations.map(
        (observation) => `[first-agent-smoke] ${context} wait observed ${observation}\n`,
      ),
    );
  }
});

test("gateway timings report bounded intervals from the exact Ready Pod", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-smoke-gateway-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, "calls");
  const podList = join(directory, "pods.json");
  const snapshotProjection = join(directory, "snapshot-projection");
  const replicaSetProjection = join(directory, "replicaset-projection");
  const deploymentProjection = join(directory, "deployment-projection");
  const workerLog = join(directory, "worker-log");
  const nodeLog = join(directory, "node-log");
  const gatewayLog = join(directory, "gateway-log");
  await writeFile(
    join(directory, "kubectl"),
    `#!/bin/sh
printf "%s\\n" "$*" >> "$SMOKE_POD_CALLS"
case "$6" in
  pods) exec /bin/cat "$SMOKE_POD_LIST" ;;
  pod/unlogged-node)
    printf '%s' 'unlogged node diagnostic' >&2
    /bin/cat "$SMOKE_NODE_LOG"
    if [ -n "$SMOKE_NODE_ERROR" ]; then exit 1; fi
    ;;
  pod/unlogged-pod)
    printf '%s' 'unlogged gateway diagnostic' >&2
    /bin/cat "$SMOKE_GATEWAY_LOG"
    if [ -n "$SMOKE_GATEWAY_ERROR" ]; then exit 1; fi
    ;;
  pod)
    if [ "$7" = unlogged-pod ]; then
      printf '%s' "$SMOKE_GATEWAY_CURRENT"
    else
      printf '%s' "$SMOKE_NODE_CURRENT"
    fi
    ;;
  deployment/openclaw-enterprise-worker)
    printf '%s' "unlogged worker diagnostic" >&2
    /bin/cat "$SMOKE_WORKER_LOG"
    if [ -n "$SMOKE_WORKER_LOG_ERROR" ]; then exit 1; fi
    ;;
  configmap|replicasets.v1.apps|deployments.v1.apps)
    # A quiet parent can still collect stderr. Check the child's open descriptor.
    if [ -d /proc/self/fd ] && ! [ /proc/self/fd/2 -ef /dev/null ]; then
      exit 1
    fi
    if [ "$6" = configmap ]; then
      /bin/cat "$SMOKE_SNAPSHOT_PROJECTION"
      error=$SMOKE_SNAPSHOT_ERROR
    elif [ "$6" = replicasets.v1.apps ]; then
      case "\${11}" in
        *'.metadata.ownerReferences}')
          printf '%s' "$SMOKE_REPLICASET_OWNERS"
          error=$SMOKE_REPLICASET_OWNERS_ERROR
          ;;
        *)
          /bin/cat "$SMOKE_REPLICASET_PROJECTION"
          if [ -n "$SMOKE_REPLICASET_STALL" ]; then
            exec "$SMOKE_TEST_NODE" -e '
              const fs = require("node:fs");
              const marker = process.env.SMOKE_REPLICASET_STALL;
              fs.writeFileSync(marker, String(process.pid));
              setTimeout(() => fs.appendFileSync(marker, " expired"), 10_000);
            '
          fi
          error=$SMOKE_REPLICASET_ERROR
          ;;
      esac
    else
      /bin/cat "$SMOKE_DEPLOYMENT_PROJECTION"
      error=$SMOKE_DEPLOYMENT_ERROR
    fi
    if [ -n "$error" ]; then
      printf "%s\\n" "$error" >&2
      exit 1
    fi
    ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const keyPath = join(directory, "key");
  const stack = {
    directory,
    keyPath,
    kubeconfig: join(directory, "kubeconfig"),
    context: "fixture",
    origin: "http://127.0.0.1",
    namespaceId: "smoke",
    state: { keyPath, cluster: "fixture", apiPort: 0, platformNamespace: "fixture" },
    api: async () => assert.fail("gateway observation made an API call"),
  };
  const context = "channel-proxy-move-deploy-a" as const;
  const agentId = "agt_00000000-0000-4000-8000-000000000004";
  const initialRevision = "rev_00000000-0000-4000-8000-000000000002";
  // Hashes of the fixture Agent ID and revisions in the Kubernetes ConfigMap names.
  const initialConfigMap = "gateway-55ec0f2908b7-rev-79a910c37317";
  const configMap = "gateway-55ec0f2908b7-rev-0564d7e3f77e";
  const labels = {
    "openclaw.dev/agent": agentId,
    "openclaw.dev/workload-role": "gateway",
    "openclaw.dev/revision": revision,
  };
  const running = (startedAt: string) => ({ running: { startedAt } });
  const gateway = {
    name: "gateway",
    ready: true,
    restartCount: 0,
    state: running("2026-03-02T07:00:19Z"),
  };
  const sidecar = { ...gateway, name: "envoy", state: running("2026-03-02T07:00:08Z") };
  const scheduled = {
    type: "PodScheduled",
    status: "True",
    lastTransitionTime: "2026-03-02T07:00:07Z",
  };
  const ready = { type: "Ready", status: "True", lastTransitionTime: "2026-03-02T07:00:41Z" };
  const pod = {
    metadata: {
      labels,
      name: "unlogged-pod",
      namespace: "unlogged-namespace",
      creationTimestamp: "2026-03-02T07:00:00Z",
    },
    spec: { volumes: [{ configMap: { name: configMap } }] },
    status: {
      phase: "Running",
      conditions: [scheduled, ready],
      containerStatuses: [sidecar, gateway],
    },
  };
  const oldPod = {
    ...pod,
    // The stale Pod is also Ready, but all of its intervals differ from the requested Pod's.
    metadata: {
      ...pod.metadata,
      labels: { ...labels, "openclaw.dev/revision": initialRevision },
      name: "unlogged-old-pod",
      creationTimestamp: "2026-03-02T06:59:00Z",
    },
    status: {
      ...pod.status,
      conditions: [
        { ...scheduled, lastTransitionTime: "2026-03-02T06:59:01Z" },
        { ...ready, lastTransitionTime: "2026-03-02T06:59:06Z" },
      ],
      containerStatuses: [sidecar, { ...gateway, state: running("2026-03-02T06:59:03Z") }],
    },
    spec: { volumes: [{ configMap: { name: initialConfigMap } }] },
  };
  const otherAgent = {
    ...pod,
    metadata: { ...pod.metadata, labels: { ...labels, "openclaw.dev/agent": "another-agent" } },
  };
  const harness = (
    revisionId: string,
    creationTimestamp: string,
    lastTransitionTime: string,
    owner = agentId,
  ) => ({
    metadata: {
      name: `unlogged-harness-${revisionId}`,
      namespace: pod.metadata.namespace,
      labels: {
        "openclaw.dev/agent": owner,
        "openclaw.dev/workload-role": "agent",
        "openclaw.dev/revision": revisionId,
      },
      creationTimestamp,
    },
    status: { phase: "Running", conditions: [{ ...ready, lastTransitionTime }] },
  });
  const initialHarness = harness(initialRevision, "2026-03-02T06:58:57Z", "2026-03-02T06:58:59Z");
  const movedHarness = harness(revision, "2026-03-02T07:00:02Z", "2026-03-02T07:00:12Z");
  const movedHarnessCreated = "revisionToHarnessPodCreationMs=3875";
  const agent = {
    ...gateway,
    name: "agent",
    containerID: "containerd://unlogged-agent",
    state: running("2026-03-02T07:00:05Z"),
  };
  const nodePod = {
    metadata: {
      ...movedHarness.metadata,
      name: "unlogged-node",
      namespace: "unlogged-node-ns",
      uid: "unlogged-uid",
    },
    status: { ...movedHarness.status, containerStatuses: [sidecar, agent] },
  };
  const currentNode = [
    nodePod.metadata.name,
    nodePod.metadata.namespace,
    nodePod.metadata.uid,
    "",
    agentId,
    revision,
    "agent",
    "Running",
    agent.containerID,
    "0",
    agent.state.running.startedAt,
  ].join("\t");
  const hello = "node host gateway connected: unlogged-peer";
  const unavailable =
    "node host gateway connect failed: gateway rejected websocket upgrade (HTTP 503)";
  const connected = `2026-03-02T07:00:10.123456789Z ${hello}\n`;
  const withContainers = (...containerStatuses: unknown[]) => ({
    ...pod,
    status: { ...pod.status, containerStatuses },
  });
  const containerID = "containerd://unlogged-gateway";
  const startupPod = {
    ...withContainers(sidecar, { ...gateway, containerID }),
    metadata: { ...pod.metadata, uid: "unlogged-gateway-uid", resourceVersion: "345" },
  };
  const currentGateway = [
    pod.metadata.name,
    pod.metadata.namespace,
    startupPod.metadata.uid,
    "",
    agentId,
    revision,
    "gateway",
    "Running",
    startupPod.metadata.resourceVersion,
    containerID,
    "0",
    gateway.state.running.startedAt,
  ].join("\t");
  // The wrapper starts after the container. Its elapsed time cannot split the Pod interval.
  const marker =
    '2026-03-02T07:00:21.345678901Z {"event":"runtime.startup_phase","container":"gateway","phase":"native-spawn","outcome":"ok","ms":1234,"sinceStartMs":1234}\n';
  const startup = {
    // A busy Gateway can write more than 64 lines after its startup marker.
    stdout: marker + "2026-03-02T07:00:22Z unlogged gateway output\n".repeat(80),
    current: currentGateway,
    fields:
      "gatewayStartToSpawnMarkerMs=2345 spawnMarkerToLatestPodReadyMs=19655 gatewayWrapperToSpawnMarkerMs=1234",
  };
  const invalidStartup: [label: string, stdout: string, current?: string][] = [
    ["replacement Pod", marker, currentGateway.replace(startupPod.metadata.uid, "other")],
    ["changed container", marker, currentGateway.replace(containerID, "containerd://other")],
    ["Gateway restarted", marker, currentGateway.replace("\t0\t", "\t1\t")],
    ["Pod changed during log read", marker, currentGateway.replace("345", "346")],
    ["failed marker", marker.replace('"ok"', '"failed"')],
    ["wrong container", marker.replace('"gateway"', '"agent"')],
    ["duplicate marker", startup.stdout + marker],
    ["duplicate field", marker.replace('"ok"', '"failed","outcome":"ok"')],
    ["inconsistent elapsed times", marker.replace("1234", "1235")],
    ["wrapper predates container", marker.replaceAll("1234", "2346")],
    [
      "before container start",
      marker.replace("21.345678901", "18.999999999").replaceAll("1234", "0"),
    ],
    ["after Ready by one nanosecond", marker.replace("21.345678901", "41.000000001")],
    ["native respawn", marker + marker.replace("native-spawn", "gateway-respawn")],
    ["unterminated marker", marker.trimEnd()],
  ];
  const scheduledMs = "createdToScheduledMs=7000";
  const startMs = "scheduledToGatewayStartMs=12000";
  const readyMs = "gatewayStartToLatestPodReadyMs=22000";
  const submitted = { id: revision, createdAt: "2026-03-02T06:59:58.125Z" };
  const snapshotOutput = [
    configMap,
    pod.metadata.namespace,
    agentId,
    "true",
    "2026-03-02T06:59:59Z",
    "",
  ].join("\t");
  const invalidSnapshots: [label: string, stdout: string, stderr?: string][] = [
    ["malformed snapshot timestamp", snapshotOutput.replace("2026-03-02", "2026-02-30")],
    ["snapshot precedes revision creation", snapshotOutput.replace("06:59:59", "06:59:58")],
    ["snapshot follows Pod creation", snapshotOutput.replace("06:59:59", "07:00:01")],
    ["mutable ConfigMap", snapshotOutput.replace("\ttrue\t", "\tfalse\t")],
    [
      "snapshot belongs to a different Agent",
      snapshotOutput.replace(agentId, "unlogged-other-agent"),
    ],
    ["snapshot belongs to another revision", snapshotOutput.replace(configMap, initialConfigMap)],
    ["snapshot is being deleted", snapshotOutput + "2026-03-02T07:00:00Z"],
    ["oversized projection with a valid prefix", snapshotOutput + "x".repeat(1_024)],
    ["failed lookup with a valid-looking projection", snapshotOutput, "unlogged kubectl failure"],
  ];
  const movedGatewayTiming = {
    context,
    fields: [scheduledMs, startMs, readyMs],
    submitted,
    creationMs: 1875,
    snapshot: { name: configMap },
  };
  const validSnapshot = {
    name: configMap,
    stdout: snapshotOutput,
    fields: "revisionToGatewayConfigMapCreationMs=875 gatewayConfigMapToPodCreationMs=1000",
  };
  // The selected Pod's controller splits a ten-second gap. A Ready predecessor
  // and a non-controlling reference must not supply the midpoint.
  const owner = {
    apiVersion: "apps/v1",
    kind: "ReplicaSet",
    name: "unlogged-rs",
    uid: "4eab3094-c325-4c24-b48a-18a9a5ea5764",
    controller: true,
  };
  const withOwners = (...ownerReferences: unknown[]) => ({
    ...pod,
    metadata: { ...pod.metadata, ownerReferences },
  });
  const replicaSetOutput = [
    owner.apiVersion,
    owner.kind,
    owner.name,
    pod.metadata.namespace,
    owner.uid,
    "2026-03-02T06:59:56Z",
    "",
  ].join("\t");
  const splitTiming = {
    ...movedGatewayTiming,
    submitted: { id: revision, createdAt: "2026-03-02T06:59:48.125Z" },
    creationMs: 11875,
    items: [
      oldPod,
      withOwners(
        {
          ...owner,
          name: "unlogged-other-rs",
          uid: "f377231c-8091-4a83-9e13-a716f36cd55b",
          controller: false,
        },
        owner,
      ),
    ],
    snapshot: {
      name: configMap,
      stdout: snapshotOutput.replace("06:59:59", "06:59:50"),
      fields: "revisionToGatewayConfigMapCreationMs=1875 gatewayConfigMapToPodCreationMs=10000",
    },
  };
  const deploymentOwner = {
    ...owner,
    kind: "Deployment",
    name: "unlogged-deployment",
    uid: "08a6fffa-edf6-4c8b-8c48-10069d39d65d",
  };
  const controlledReplicaSet = {
    stdout: replicaSetOutput,
    fields: "gatewayConfigMapToReplicaSetCreationMs=6000 gatewayReplicaSetToPodCreationMs=4000",
  };
  const ownerOutput =
    replicaSetOutput + "\t" + JSON.stringify([{ ...owner, controller: false }, deploymentOwner]);
  const deploymentOutput = [
    deploymentOwner.apiVersion,
    deploymentOwner.kind,
    deploymentOwner.name,
    pod.metadata.namespace,
    deploymentOwner.uid,
    "2026-03-02T06:59:52Z",
    "",
  ].join("\t");
  const workerPass = (fields: Record<string, unknown>) =>
    JSON.stringify({
      service: "occ-worker",
      event: "worker.completed",
      operation: "agent_revision.reconcile",
      namespaceId: stack.namespaceId,
      agentId,
      revisionId: revision,
      workId: `agent_revision:${revision}:reconcile`,
      message: "private diagnostic sentinel",
      ...fields,
    }) + "\n";
  // Swap only the Gateway removal durations to make the retry win both measurements.
  const stopPasses = (yieldedMs: number, retryMs: number) =>
    workerPass({ code: "PREDECESSOR_STOP_YIELDED", predecessorGatewayRemovalMs: yieldedMs }) +
    workerPass({
      code: "unlogged-code",
      predecessorGatewayRemovalMs: retryMs,
      predecessorHarnessStopMs: 276,
      predecessorChannelRetireMs: 5539,
      channelPrepareMs: 5626,
      channelWaitInstalledMs: 5380,
    });
  const retryPreparation = "channelPrepareMs=5626 channelWaitInstalledMs=5380";
  const retryFields = `predecessorHarnessStopMs=276 predecessorChannelRetireMs=5539 ${retryPreparation}`;
  const measuredDeployment = {
    stdout: deploymentOutput,
    fields:
      "gatewayConfigMapToDeploymentCreationMs=2000 gatewayDeploymentToReplicaSetCreationMs=4000",
  };
  // Supply a readable node and a slower pass for another revision. Only the move
  // reads the node log, and each deployment must report its own preparation.
  const comparison = {
    ...splitTiming,
    items: [withOwners(owner), nodePod],
    harnessFields: [
      "revisionToHarnessPodCreationMs=13875",
      "revisionToHarnessPodLatestReadyMs=23875",
    ],
    replicaSet: controlledReplicaSet,
    ownerRead: { stdout: ownerOutput },
    deployment: measuredDeployment,
  };
  const revisionCreated = Date.parse(splitTiming.submitted.createdAt);
  const stopping = { predecessorStoppingAtMs: revisionCreated + 400 };
  const preparation = {
    stdout:
      workerPass({
        revisionId: initialRevision,
        workId: `agent_revision:${initialRevision}:reconcile`,
        channelPrepareMs: 9000,
      }) + workerPass({ channelPrepareMs: 1600, channelWaitInstalledMs: 1400, ...stopping }),
    fields: "channelPrepareMs=1600 channelWaitInstalledMs=1400",
  };
  const invalidDeployments: [label: string, stdout: string, stderr?: string][] = [
    [
      "replacement Deployment at the same time",
      deploymentOutput.replace(deploymentOwner.uid, "other-uid"),
    ],
    ["Deployment predates ConfigMap", deploymentOutput.replace("06:59:52", "06:59:49")],
    ["Deployment follows ReplicaSet", deploymentOutput.replace("06:59:52", "06:59:57")],
    [
      "wrong Deployment namespace",
      deploymentOutput.replace(pod.metadata.namespace, "other-namespace"),
    ],
    ["deleting Deployment", deploymentOutput + "2026-03-02T07:00:01Z"],
    ["oversized Deployment output", deploymentOutput + "x".repeat(1_024)],
    ["Deployment read denied", deploymentOutput, "forbidden"],
  ];
  const invalidReplicaSets: [label: string, stdout: string, stderr?: string][] = [
    ["same name, replacement UID", replicaSetOutput.replace(owner.uid, "unlogged-other-uid")],
    ["wrong namespace", replicaSetOutput.replace(pod.metadata.namespace, "other-namespace")],
    ["wrong name", replicaSetOutput.replace(owner.name, "other-rs")],
    ["wrong live API version", replicaSetOutput.replace("apps/v1", "apps/v1beta1")],
    ["wrong live kind", replicaSetOutput.replace("ReplicaSet", "Deployment")],
    ["deleting ReplicaSet", replicaSetOutput + "2026-03-02T07:00:01Z"],
    ["ReplicaSet predates snapshot", replicaSetOutput.replace("06:59:56", "06:59:49")],
    ["ReplicaSet follows Pod", replicaSetOutput.replace("06:59:56", "07:00:01")],
    ["invalid ReplicaSet date", replicaSetOutput.replace("2026-03-02", "2026-02-30")],
    ["oversized ReplicaSet output", replicaSetOutput + "x".repeat(1_024)],
    ["failed ReplicaSet lookup", replicaSetOutput, "unlogged ReplicaSet failure"],
  ];
  type GatewayTimingContext =
    ChannelProxyDeployment | "reader-successor" | "codex-after-stop" | undefined;
  type LogSample = { stdout: string; error?: string; current?: string; fields?: string };
  const observations: {
    label: string;
    items: unknown[];
    context: GatewayTimingContext;
    fields: string[];
    submitted?: { id: string; createdAt: unknown };
    creationMs?: number;
    harnessFields?: string[];
    podName?: string;
    snapshot?: { name: string; stdout?: string; stderr?: string; fields?: string };
    replicaSet?: { stdout: string; stderr?: string; fields?: string; stall?: true };
    ownerRead?: { stdout: string; stderr?: string };
    deployment?: { stdout: string; stderr?: string; fields?: string };
    worker?: {
      stdout: string;
      error?: string;
      fields?: string;
      stopMs?: number;
      stoppingOffsetMs?: number;
      passes?: string[];
    };
    node?: LogSample;
    startup?: LogSample;
    expireAfter?: string;
  }[] = [
    {
      label: "initial Harness is Ready before Gateway creation",
      items: [pod, oldPod, initialHarness],
      context: "channel-proxy-initial-deploy-a",
      fields: [
        "createdToScheduledMs=1000",
        "scheduledToGatewayStartMs=2000",
        "gatewayStartToLatestPodReadyMs=3000",
      ],
      submitted: {
        id: initialRevision,
        createdAt: "2026-03-02T06:58:55.210Z",
      },
      creationMs: 4790,
      harnessFields: [
        "revisionToHarnessPodCreationMs=1790",
        "revisionToHarnessPodLatestReadyMs=3790",
      ],
      podName: "unlogged-old-pod",
      snapshot: { name: initialConfigMap },
    },
    {
      ...movedGatewayTiming,
      label: "Gateway precedes replacement Harness creation alongside the Ready predecessor",
      items: [oldPod, initialHarness, pod, movedHarness],
      harnessFields: [movedHarnessCreated, "revisionToHarnessPodLatestReadyMs=13875"],
      snapshot: validSnapshot,
    },
    // Resource timestamps lose fractions of a second. The node log still
    // distinguishes a connection before revision creation from one after it.
    {
      ...movedGatewayTiming,
      label: "Harness starts in the revision's first second",
      items: [
        pod,
        {
          ...nodePod,
          metadata: { ...nodePod.metadata, creationTimestamp: "2026-03-02T06:59:58Z" },
          status: {
            ...nodePod.status,
            containerStatuses: [{ ...agent, state: running("2026-03-02T06:59:58Z") }],
          },
        },
      ],
      harnessFields: ["revisionToHarnessPodLatestReadyMs=13875"],
      node: {
        stdout: `2026-03-02T06:59:58.124999999Z ${hello}\n2026-03-02T06:59:58.500Z ${hello}\n`,
        current: currentNode.replace("07:00:05", "06:59:58"),
        fields: "revisionToEarliestSampledHelloMs=375",
      },
    },
    {
      label: "Gateway created in the revision's first second",
      context,
      items: [pod, nodePod],
      fields: movedGatewayTiming.fields,
      submitted: { id: revision, createdAt: "2026-03-02T07:00:00.125Z" },
      harnessFields: [
        "revisionToHarnessPodCreationMs=1875",
        "revisionToHarnessPodLatestReadyMs=11875",
      ],
      node: {
        stdout: connected,
        current: currentNode,
        fields: "revisionToEarliestSampledHelloMs=9998",
      },
    },
    ...[
      {
        label: "earliest sampled hello and latest preceding upgrade refusal in the exact Harness",
        node: {
          stdout: [
            `2026-03-02T07:00:11Z ${hello}\n`,
            `2026-03-02T07:00:07.5Z ${unavailable}\n`,
            `2026-03-02T07:00:08.123999Z ${unavailable}: unlogged-response-body\n`,
            connected,
            `2026-03-02T07:00:10.123456790Z ${unavailable}\n`,
          ].join(""),
          current: currentNode,
          fields: "revisionToEarliestSampledHelloMs=11998 lastSampled503ToHelloMs=1999",
        },
      },
      {
        label: "unrelated, stale and malformed lines do not imply a sampled 503",
        node: {
          stdout: [
            `2026-02-30T07:00:06Z ${unavailable}\n`,
            `2026-02-30T07:00:06Z ${hello}\n`,
            `2026-03-02T07:00:04Z ${unavailable}\n`,
            `2026-03-02T07:00:06.1234567890Z ${unavailable}\n`,
            `2026-03-02T07:00:07Z ${unavailable}x\n`,
            `2026-03-02T07:00:08Z unrelated ${hello}\n`,
            `2026-03-02T07:00:09Z ${hello}\n`,
          ].join(""),
          current: currentNode,
          fields: "revisionToEarliestSampledHelloMs=10875",
        },
      },
      { label: "unterminated hello", node: { stdout: connected.trimEnd(), current: currentNode } },
      {
        label: "same name, replaced node Pod",
        node: {
          stdout: connected,
          current: currentNode.replace(nodePod.metadata.uid, "another-uid"),
        },
      },
      {
        label: "agent restarted during read",
        node: { stdout: connected, current: currentNode.replace("\t0\t", "\t1\t") },
      },
      { label: "oversized agent log", node: { stdout: connected + "x".repeat(65536) } },
      { label: "agent log read failed", node: { stdout: connected, error: "unlogged failure" } },
    ].map((control) => ({
      ...movedGatewayTiming,
      items: [oldPod, initialHarness, pod, nodePod],
      harnessFields: [movedHarnessCreated, "revisionToHarnessPodLatestReadyMs=13875"],
      snapshot: validSnapshot,
      ...control,
    })),
    ...[
      { label: "Gateway startup without a Harness sample", startup },
      { label: "failed Gateway read", startup: { stdout: marker, error: "unlogged failure" } },
      { label: "oversized Gateway log", startup: { stdout: marker + "x".repeat(65536) } },
      ...invalidStartup.map(([label, stdout, current = currentGateway]) => ({
        label,
        startup: { stdout, current },
      })),
    ].map((control) => ({ ...movedGatewayTiming, items: [oldPod, startupPod], ...control })),
    ...[
      { label: "split at the wrapper's pre-launch log timestamp", startup },
      {
        label: "node observation exhausts the shared budget",
        expireAfter: "sampled file node connection",
      },
    ].map((control) => ({
      ...movedGatewayTiming,
      items: [startupPod, nodePod],
      harnessFields: [movedHarnessCreated, "revisionToHarnessPodLatestReadyMs=13875"],
      node: {
        stdout: connected,
        current: currentNode,
        fields: "revisionToEarliestSampledHelloMs=11998",
      },
      ...control,
    })),
    // Compare the same bounded fields before channel setup, even with a stale Ready Pod present.
    ...(["reader-successor", "codex-after-stop"] as const).map((context) => ({
      ...movedGatewayTiming,
      label: context,
      items: [oldPod, startupPod, nodePod],
      context,
      harnessFields: [movedHarnessCreated, "revisionToHarnessPodLatestReadyMs=13875"],
      snapshot: validSnapshot,
    })),
    ...invalidSnapshots.map(([label, stdout, stderr]) => ({
      ...movedGatewayTiming,
      label,
      items: [pod],
      snapshot: { name: configMap, stdout, ...(stderr === undefined ? {} : { stderr }) },
    })),
    {
      ...splitTiming,
      label: "exact controlling ReplicaSet splits the selected Pod's configuration gap",
      replicaSet: controlledReplicaSet,
      ownerRead: { stdout: replicaSetOutput + "\t" },
    },
    {
      ...comparison,
      label: "initial A samples preparation when adding the channel proxy",
      context: "channel-proxy-initial-deploy-a",
      worker: preparation,
    },
    {
      ...comparison,
      label: "clearing A's proxy still samples preparation",
      context: "channel-proxy-clear-deploy-a",
      worker: { ...preparation, stoppingOffsetMs: 400 },
    },
    { ...comparison, label: "initial B skips logs", context: "channel-proxy-initial-deploy-b" },
    {
      ...comparison,
      label: "TLS control skips logs",
      context: "channel-proxy-tls-control-deploy-a",
    },
    {
      ...splitTiming,
      label: "the controlling Deployment's creation splits the ConfigMap to ReplicaSet interval",
      replicaSet: controlledReplicaSet,
      ownerRead: { stdout: ownerOutput },
      deployment: measuredDeployment,
      worker: {
        stdout: [
          "unstructured log line\n",
          workerPass({ agentId: "other", channelPrepareMs: 6500, predecessorHarnessStopMs: 6500 }),
          workerPass({
            revisionId: initialRevision,
            workId: `agent_revision:${initialRevision}:reconcile`,
            channelPrepareMs: 7500,
            predecessorHarnessStopMs: 7500,
            predecessorGatewayRemovalMs: 7500,
            predecessorChannelRetireMs: 7500,
          }),
          workerPass({ workId: "other", channelPrepareMs: 8500, predecessorHarnessStopMs: 8500 }),
          workerPass({
            predecessorChannelRetireMs: 500,
            predecessorGatewayRemovalMs: -1,
            channelPrepareMs: 9500,
            channelWaitInstalledMs: 9600,
          }),
          workerPass({ channelPrepareMs: 9999, channelWaitInstalledMs: "unlogged" }),
          workerPass({ channelPrepareMs: 1800, channelWaitInstalledMs: 1500 }),
          workerPass({ service: "other", predecessorHarnessStopMs: 2600 }),
          workerPass({ event: "worker.started", predecessorHarnessStopMs: 2600 }),
          workerPass({ operation: "other", predecessorHarnessStopMs: 2600 }),
          workerPass({ predecessorHarnessStopMs: 2100 }),
          workerPass({
            channelPrepareMs: 150,
            channelWaitInstalledMs: 50,
            predecessorHarnessStopMs: 100,
          }),
          ...[2300.5, "2400", 3600001].map((invalid) =>
            workerPass({
              predecessorHarnessStopMs: invalid,
              predecessorGatewayRemovalMs: invalid,
              predecessorChannelRetireMs: invalid,
            }),
          ),
          workerPass({ channelPrepareMs: 8000, predecessorHarnessStopMs: 8000 }).trimEnd(),
        ].join(""),
        fields: "channelPrepareMs=1800 channelWaitInstalledMs=1500",
        stopMs: 2100,
        passes: [
          "Worker pass with longest sampled predecessor channel retirement predecessorChannelRetireMs=500",
        ],
      },
    },
    {
      ...splitTiming,
      label: "Deployment and ReplicaSet created in the same second",
      worker: {
        stdout: workerPass({
          predecessorGatewayRemovalMs: 0,
          predecessorHarnessStopMs: 0,
          predecessorChannelRetireMs: 0,
          channelPrepareMs: 0,
          channelWaitInstalledMs: 0,
        }),
        fields: "channelPrepareMs=0 channelWaitInstalledMs=0",
        stopMs: 0,
        passes: [
          "Worker pass with longest sampled predecessor Gateway removal and channel retirement predecessorGatewayRemovalMs=0 predecessorHarnessStopMs=0 predecessorChannelRetireMs=0 channelPrepareMs=0 channelWaitInstalledMs=0",
        ],
      },
      replicaSet: controlledReplicaSet,
      ownerRead: { stdout: ownerOutput },
      deployment: {
        stdout: deploymentOutput.replace("06:59:52", "06:59:56"),
        fields:
          "gatewayConfigMapToDeploymentCreationMs=6000 gatewayDeploymentToReplicaSetCreationMs=0",
      },
    },
    {
      ...splitTiming,
      label: "an expired sample preserves the ReplicaSet split and skips the owner read",
      replicaSet: controlledReplicaSet,
      expireAfter: "sampled gateway ReplicaSet offsets",
    },
    ...[
      {
        label: "repeated stop records agree across passes and ignore unrelated work",
        worker: {
          stdout:
            workerPass({ predecessorStoppingAtMs: revisionCreated + 1250 }) +
            workerPass({}) +
            workerPass({ predecessorStoppingAtMs: revisionCreated + 1250 }) +
            workerPass({ namespaceId: "other", predecessorStoppingAtMs: revisionCreated }) +
            workerPass({ workId: "other", predecessorStoppingAtMs: revisionCreated }),
          stoppingOffsetMs: 1250,
        },
      },
      {
        label: "the stop record can share the revision creation millisecond",
        worker: {
          stdout: workerPass({ predecessorStoppingAtMs: revisionCreated }),
          stoppingOffsetMs: 0,
        },
      },
      ...[
        String(revisionCreated),
        revisionCreated + 0.5,
        revisionCreated - 1,
        revisionCreated + 3600001,
      ].map((predecessorStoppingAtMs) => ({
        label: "omit malformed or out-of-range stop records",
        worker: { stdout: workerPass({ predecessorStoppingAtMs }) },
      })),
      ...[null, revisionCreated + 800].map((predecessorStoppingAtMs) => ({
        label: "a conflicting stop record suppresses only the offset",
        worker: {
          ...preparation,
          stdout: workerPass({ predecessorStoppingAtMs }) + preparation.stdout,
        },
      })),
      {
        label: "preparation exhausts the shared deadline before the stop offset",
        worker: preparation,
        expireAfter: "longest sampled Worker channel preparation",
      },
      {
        label: "yielded Gateway removal and retry channel retirement stay on their own passes",
        worker: {
          stdout: stopPasses(1249, 49),
          fields: retryPreparation,
          stopMs: 276,
          passes: [
            "Worker pass with longest sampled predecessor Gateway removal (stop yielded) predecessorGatewayRemovalMs=1249",
            `Worker pass with longest sampled predecessor channel retirement predecessorGatewayRemovalMs=49 ${retryFields}`,
          ],
        },
      },
      {
        label: "a Gateway removal tie keeps the first pass and the retry's channel retirement",
        worker: {
          stdout: stopPasses(0, 0),
          fields: retryPreparation,
          stopMs: 276,
          passes: [
            "Worker pass with longest sampled predecessor Gateway removal (stop yielded) predecessorGatewayRemovalMs=0",
            `Worker pass with longest sampled predecessor channel retirement predecessorGatewayRemovalMs=0 ${retryFields}`,
          ],
        },
      },
      {
        label: "the retry has both longest durations and is reported once",
        worker: {
          stdout: stopPasses(49, 1249),
          fields: retryPreparation,
          stopMs: 276,
          passes: [
            `Worker pass with longest sampled predecessor Gateway removal and channel retirement predecessorGatewayRemovalMs=1249 ${retryFields}`,
          ],
        },
      },
      {
        label: "longest worker pass never waited",
        worker: {
          stdout:
            workerPass({ channelPrepareMs: 80, predecessorHarnessStopMs: -1 }) +
            workerPass({ channelPrepareMs: 60, channelWaitInstalledMs: 50 }),
          fields: "channelPrepareMs=80",
        },
      },
      {
        label: "worker read failure",
        worker: { stdout: workerPass({ channelPrepareMs: 55 }), error: "denied" },
      },
      {
        label: "oversized worker log after a valid record",
        worker: { stdout: workerPass({ channelPrepareMs: 55 }) + "x".repeat(65536) },
      },
      { label: "older worker without timings", worker: { stdout: workerPass({}) } },
    ].map((control) => ({
      ...splitTiming,
      replicaSet: controlledReplicaSet,
      ownerRead: { stdout: ownerOutput },
      deployment: measuredDeployment,
      ...control,
    })),
    ...invalidDeployments.map(([label, stdout, stderr]) => ({
      ...splitTiming,
      label,
      replicaSet: controlledReplicaSet,
      ownerRead: { stdout: ownerOutput },
      deployment: { stdout, ...(stderr === undefined ? {} : { stderr }) },
    })),
    ...[
      { label: "owner read denied", stdout: ownerOutput, stderr: "forbidden" },
      {
        label: "replacement ReplicaSet on owner read",
        stdout: ownerOutput.replace(owner.uid, "other-uid"),
      },
      {
        label: "deleting ReplicaSet on owner read",
        stdout: ownerOutput.replace("\t\t", "\t2026-03-02T07:00:01Z\t"),
      },
      { label: "malformed ReplicaSet owners", stdout: replicaSetOutput + "\t{" },
      {
        label: "ambiguous ReplicaSet controller",
        stdout: replicaSetOutput + "\t" + JSON.stringify([deploymentOwner, owner]),
      },
      {
        label: "too many ReplicaSet owners",
        stdout: replicaSetOutput + "\t" + JSON.stringify([...Array(64).fill({}), deploymentOwner]),
      },
      {
        label: "oversized ReplicaSet owners",
        stdout: replicaSetOutput + "\t" + JSON.stringify(Array(65).fill(deploymentOwner)),
      },
    ].map(({ label, ...ownerRead }) => ({
      ...splitTiming,
      label,
      replicaSet: controlledReplicaSet,
      ownerRead,
    })),
    {
      ...splitTiming,
      label: "ReplicaSet and Pod created in the same second",
      replicaSet: {
        stdout: replicaSetOutput.replace("06:59:56", "07:00:00"),
        fields: "gatewayConfigMapToReplicaSetCreationMs=10000 gatewayReplicaSetToPodCreationMs=0",
      },
      ownerRead: { stdout: replicaSetOutput.replace("06:59:56", "07:00:00") + "\t" },
    },
    {
      ...splitTiming,
      label: "valid ReplicaSet without a verified snapshot",
      snapshot: { name: configMap, stdout: splitTiming.snapshot.stdout.replace("true", "false") },
      replicaSet: { stdout: replicaSetOutput },
    },
    {
      ...splitTiming,
      label: "stalled ReplicaSet preserves snapshot timing",
      replicaSet: { stdout: replicaSetOutput, stall: true },
    },
    ...invalidReplicaSets.map(([label, stdout, stderr]) => ({
      ...splitTiming,
      label,
      replicaSet: { stdout, ...(stderr === undefined ? {} : { stderr }) },
    })),
    ...[
      { label: "non-controlling ReplicaSet", refs: [{ ...owner, controller: false }] },
      { label: "ambiguous controller", refs: [owner, { ...owner, kind: "Deployment" }] },
      { label: "malformed controller flag", refs: [owner, { ...owner, controller: "true" }] },
      { label: "wrong owner kind", refs: [{ ...owner, kind: "Deployment" }] },
      { label: "wrong owner API", refs: [{ ...owner, apiVersion: "apps/v1beta1" }] },
      { label: "missing owner UID", refs: [{ ...owner, uid: undefined }] },
      { label: "owner name is a flag", refs: [{ ...owner, name: "--all-namespaces" }] },
      { label: "owner name is a path", refs: [{ ...owner, name: "other/name" }] },
      { label: "owner name exceeds bound", refs: [{ ...owner, name: "x".repeat(254) }] },
    ].map(({ label, refs }) => ({ ...splitTiming, label, items: [withOwners(...refs)] })),
    {
      label: "mismatched Gateway revision label despite matching mount",
      items: [{ ...pod, metadata: { ...pod.metadata, labels: oldPod.metadata.labels } }],
      context,
      fields: movedGatewayTiming.fields,
      submitted,
      creationMs: movedGatewayTiming.creationMs,
    },
    {
      ...movedGatewayTiming,
      label: "Harness belongs to a different revision or Agent",
      items: [
        pod,
        // A replaced predecessor can also have timestamps after revision creation.
        ...[
          { "openclaw.dev/revision": initialRevision },
          { "openclaw.dev/agent": "another-agent" },
        ].map((other) => ({
          ...nodePod,
          metadata: { ...nodePod.metadata, labels: { ...nodePod.metadata.labels, ...other } },
        })),
      ],
    },
    {
      ...movedGatewayTiming,
      label: "an unsafe Harness name cannot select another log target",
      items: [pod, { ...nodePod, metadata: { ...nodePod.metadata, name: "../other" } }],
      harnessFields: [movedHarnessCreated, "revisionToHarnessPodLatestReadyMs=13875"],
    },
    {
      ...movedGatewayTiming,
      label: "two live Harness Pods match the same revision",
      items: [
        pod,
        nodePod,
        {
          metadata: { ...movedHarness.metadata, name: "unlogged-pending-harness" },
          status: { phase: "Pending" },
        },
      ],
    },
    ...[
      { label: "Harness Ready is False", conditions: [{ ...ready, status: "False" }] },
      { label: "Harness Ready is ambiguous", conditions: [ready, ready] },
      {
        label: "Harness Ready precedes creation",
        conditions: [{ ...ready, lastTransitionTime: "2026-03-02T07:00:01Z" }],
      },
      { label: "Harness conditions are malformed", conditions: ready },
      {
        label: "Harness Ready offset exceeds bound",
        conditions: [{ ...ready, lastTransitionTime: "2026-03-02T08:00:00Z" }],
      },
    ].map(({ label, conditions }) => ({
      ...movedGatewayTiming,
      label,
      items: [pod, { ...movedHarness, status: { ...movedHarness.status, conditions } }],
      harnessFields: [movedHarnessCreated],
    })),
    {
      label: "unrelated call",
      items: [pod, movedHarness],
      context: undefined,
      fields: [],
      submitted,
    },
    {
      label: "unrecognized label with a valid prefix",
      items: [pod, movedHarness],
      context: "reader-successor unlogged-timing-sentinel" as GatewayTimingContext,
      fields: [],
      submitted,
    },
    {
      label: "mismatched Agent label",
      items: [otherAgent],
      context,
      fields: [],
      submitted,
    },
    {
      label: "missing timing fields",
      items: [
        {
          ...pod,
          metadata: { ...pod.metadata, creationTimestamp: undefined },
          status: { phase: "Running", conditions: [{ type: "Ready", status: "True" }] },
        },
      ],
      context,
      fields: [],
      submitted,
    },
    {
      label: "restarted gateway",
      items: [withContainers(sidecar, { ...gateway, restartCount: 1 })],
      context,
      fields: [scheduledMs],
    },
    {
      label: "sidecar only with no revision timestamp",
      items: [withContainers(sidecar), movedHarness],
      context,
      fields: [scheduledMs],
    },
    {
      label: "ambiguous gateway status",
      items: [withContainers(gateway, gateway)],
      context,
      fields: [scheduledMs],
    },
    {
      label: "malformed gateway start",
      items: [withContainers(sidecar, { ...gateway, state: running("unlogged-invalid-time") })],
      context,
      fields: [scheduledMs],
    },
    {
      label: "ambiguous Ready transition",
      items: [{ ...pod, status: { ...pod.status, conditions: [scheduled, ready, ready] } }],
      context,
      fields: [scheduledMs, startMs],
    },
    {
      label: "unusable calendar date and backwards Ready",
      items: [
        {
          ...pod,
          metadata: { ...pod.metadata, creationTimestamp: "2026-02-30T07:00:00Z" },
          status: {
            ...pod.status,
            conditions: [scheduled, { ...ready, lastTransitionTime: "2026-03-02T07:00:15Z" }],
          },
        },
      ],
      context,
      fields: [startMs],
      submitted,
    },
    {
      label: "creation interval above its bound",
      items: [{ ...pod, metadata: { ...pod.metadata, creationTimestamp: "2026-03-02T05:00:00Z" } }],
      context,
      fields: [startMs, readyMs],
      submitted,
    },
    ...[
      { label: "missing revision time", createdAt: undefined },
      { label: "invalid revision calendar date", createdAt: "2026-02-30T06:59:58.125Z" },
      { label: "revision newer than whole-second Pod time", createdAt: "2026-03-02T07:00:00.001Z" },
      { label: "revision to creation exceeds bound", createdAt: "2026-03-02T05:59:59.999Z" },
    ].map(({ label, createdAt }) => ({
      label,
      items: [pod],
      context,
      fields: [scheduledMs, startMs, readyMs],
      submitted: { id: revision, createdAt },
    })),
  ];

  await withEnvironment(
    {
      PATH: commandPath(directory),
      SMOKE_POD_CALLS: calls,
      SMOKE_WORKER_LOG: workerLog,
      SMOKE_NODE_LOG: nodeLog,
      SMOKE_GATEWAY_LOG: gatewayLog,
      SMOKE_POD_LIST: podList,
      SMOKE_SNAPSHOT_PROJECTION: snapshotProjection,
      SMOKE_SNAPSHOT_ERROR: undefined,
      SMOKE_REPLICASET_PROJECTION: replicaSetProjection,
      SMOKE_REPLICASET_ERROR: undefined,
      SMOKE_REPLICASET_OWNERS: undefined,
      SMOKE_DEPLOYMENT_PROJECTION: deploymentProjection,
      SMOKE_DEPLOYMENT_ERROR: undefined,
    },
    async () => {
      // Advance only between the two reads, without a slow or racy wall-clock assertion.
      const now = performance.now.bind(performance);
      let offset = 0;
      let expireAfter: string | undefined;
      const clock = t.mock.method(performance, "now", () => now() + offset);
      // Capture both streams so failed lookups cannot leak identifiers or diagnostics.
      const lines: string[] = [];
      const write = t.mock.method(process.stdout, "write", (chunk: string) => {
        if (expireAfter && chunk.includes(expireAfter)) {
          offset += 2_000;
        }
        lines.push(chunk);
        return true;
      });
      const warnings: string[] = [];
      const writeWarning = t.mock.method(process.stderr, "write", (chunk: string) => {
        warnings.push(chunk);
        return true;
      });
      try {
        for (const observation of observations) {
          expireAfter = observation.expireAfter;
          await writeFile(podList, JSON.stringify({ items: observation.items }));
          await writeFile(snapshotProjection, observation.snapshot?.stdout ?? "");
          await writeFile(replicaSetProjection, observation.replicaSet?.stdout ?? "");
          await writeFile(deploymentProjection, observation.deployment?.stdout ?? "");
          await writeFile(workerLog, observation.worker?.stdout ?? "");
          await writeFile(nodeLog, observation.node?.stdout ?? "");
          await writeFile(gatewayLog, observation.startup?.stdout ?? "");
          const stallMarker = observation.replicaSet?.stall
            ? join(directory, "stalled-replicaset.pid")
            : undefined;
          const result = await withEnvironment(
            {
              SMOKE_TEST_NODE: process.execPath,
              SMOKE_REPLICASET_STALL: stallMarker,
              SMOKE_SNAPSHOT_ERROR: observation.snapshot?.stderr,
              SMOKE_REPLICASET_ERROR: observation.replicaSet?.stderr,
              SMOKE_REPLICASET_OWNERS: observation.ownerRead?.stdout,
              SMOKE_REPLICASET_OWNERS_ERROR: observation.ownerRead?.stderr,
              SMOKE_DEPLOYMENT_ERROR: observation.deployment?.stderr,
              SMOKE_WORKER_LOG_ERROR: observation.worker?.error,
              SMOKE_NODE_CURRENT: observation.node?.current,
              SMOKE_NODE_ERROR: observation.node?.error,
              SMOKE_GATEWAY_CURRENT: observation.startup?.current,
              SMOKE_GATEWAY_ERROR: observation.startup?.error,
            },
            () =>
              readyGateway(stack, agentId, observation.submitted ?? revision, observation.context),
          );
          assert.deepEqual(result, {
            namespace: "unlogged-namespace",
            pod: observation.podName ?? "unlogged-pod",
          });
          const prefix = `[first-agent-smoke] ${observation.context}:`;
          const expected: string[] = [];
          if (observation.fields.length > 0) {
            expected.push(
              `${prefix} sampled gateway Pod intervals ${observation.fields.join(" ")}\n`,
            );
          }
          if (observation.creationMs !== undefined) {
            expected.push(`${prefix} revisionToPodCreationMs=${observation.creationMs}\n`);
          }
          if (observation.harnessFields !== undefined) {
            expected.push(
              `${prefix} sampled harness Pod offsets ${observation.harnessFields.join(" ")}\n`,
            );
          }
          if (observation.snapshot?.fields !== undefined) {
            expected.push(
              `${prefix} sampled gateway configuration snapshot offsets ${observation.snapshot.fields}\n`,
            );
          }
          if (observation.replicaSet?.fields !== undefined) {
            expected.push(
              `${prefix} sampled gateway ReplicaSet offsets ${observation.replicaSet.fields}\n`,
            );
          }
          if (observation.deployment?.fields !== undefined) {
            expected.push(
              `${prefix} sampled gateway Deployment offsets ${observation.deployment.fields}\n`,
            );
          }
          if (observation.worker?.fields !== undefined) {
            expected.push(
              `${prefix} longest sampled Worker channel preparation ${observation.worker.fields}\n`,
            );
          }
          if (observation.worker?.stopMs !== undefined) {
            expected.push(
              `${prefix} longest sampled Worker predecessor Harness stop predecessorHarnessStopMs=${observation.worker.stopMs}\n`,
            );
          }
          for (const pass of observation.worker?.passes ?? []) {
            expected.push(`${prefix} ${pass}\n`);
          }
          if (observation.worker?.stoppingOffsetMs !== undefined) {
            expected.push(
              `${prefix} revisionToPredecessorStoppingRecordMs=${observation.worker.stoppingOffsetMs}\n`,
            );
          }
          if (observation.node?.fields !== undefined) {
            expected.push(`${prefix} sampled file node connection ${observation.node.fields}\n`);
          }
          if (observation.startup?.fields !== undefined) {
            expected.push(`${prefix} sampled gateway startup ${observation.startup.fields}\n`);
          }
          assert.deepEqual(lines.splice(0), expected, observation.label);
          assert.deepEqual(warnings, [], observation.label);
          if (stallMarker) {
            const pid = await readFile(stallMarker, "utf8");
            assert.match(pid, /^[1-9][0-9]*$/u, observation.label);
            assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
          }
        }
        // Timing must neither convert a selection failure to success nor log either candidate.
        await writeFile(podList, JSON.stringify({ items: [pod, pod] }));
        await assert.rejects(
          readyGateway(stack, agentId, submitted, context),
          /found 2 of 2 Agent Pods/u,
        );
        assert.deepEqual(lines, []);
        assert.deepEqual(warnings, []);
      } finally {
        clock.mock.restore();
        write.mock.restore();
        writeWarning.mock.restore();
      }
    },
  );
  const command = `--kubeconfig ${stack.kubeconfig} --context fixture get`;
  const listPods = `${command} pods --all-namespaces -l openclaw.dev/agent=${agentId} -o json`;
  // Compare the complete command so any extra output argument or field fails.
  const projection = [
    "{.metadata.name}",
    "{.metadata.namespace}",
    "{.metadata.labels.openclaw\\.dev/agent}",
    "{.immutable}",
    "{.metadata.creationTimestamp}",
    "{.metadata.deletionTimestamp}",
  ].join('{"\\t"}');
  const replicaSetFields = [
    "{.apiVersion}",
    "{.kind}",
    "{.metadata.name}",
    "{.metadata.namespace}",
    "{.metadata.uid}",
    "{.metadata.creationTimestamp}",
    "{.metadata.deletionTimestamp}",
  ].join('{"\\t"}');
  const actual = (await readFile(calls, "utf8")).trimEnd().split("\n");
  const getReplicaSet = `${command} replicasets.v1.apps ${owner.name} -n ${pod.metadata.namespace} -o jsonpath=${replicaSetFields}`;
  assert.equal(actual.shift(), listPods);
  for (const observation of observations) {
    const { label, snapshot, replicaSet, ownerRead, deployment, worker } = observation;
    // The two optional named reads can finish in either order.
    const expected: string[] = [];
    if (snapshot !== undefined) {
      expected.push(
        `${command} configmap ${snapshot.name} -n ${pod.metadata.namespace} -o jsonpath=${projection}`,
      );
    }
    if (replicaSet !== undefined) {
      expected.push(getReplicaSet);
    }
    assert.deepEqual(actual.splice(0, expected.length).sort(), expected.sort(), label);
    if (ownerRead !== undefined) {
      assert.equal(actual.shift(), getReplicaSet + '{"\\t"}{.metadata.ownerReferences}', label);
    }
    if (deployment !== undefined) {
      assert.equal(
        actual.shift(),
        `${command} deployments.v1.apps ${deploymentOwner.name} -n ${pod.metadata.namespace} -o jsonpath=${replicaSetFields}`,
        label,
      );
    }
    if (worker) {
      assert.equal(
        actual.shift(),
        `--kubeconfig ${stack.kubeconfig} --context fixture logs deployment/openclaw-enterprise-worker -n fixture -c worker --tail=64 --limit-bytes=65537`,
        label,
      );
    }
    for (const [sample, role, { name, namespace }] of [
      [observation.node, "agent", nodePod.metadata],
      [observation.startup, "gateway", startupPod.metadata],
    ] as const) {
      if (!sample) {
        continue;
      }
      assert.equal(
        actual.shift(),
        `--kubeconfig ${stack.kubeconfig} --context fixture logs pod/${name} -n ${namespace} -c ${role} --timestamps${role === "agent" ? " --tail=64" : ""} --limit-bytes=65537`,
        label,
      );
      if (sample.current !== undefined) {
        const read = actual.shift();
        assert.ok(read);
        assert.ok(read.startsWith(`${command} pod ${name} -n ${namespace} -o jsonpath=`), label);
        assert.ok(read.includes(`@.name=="${role}"`), label);
        if (role === "gateway") {
          assert.ok(read.includes("{.metadata.resourceVersion}"), label);
        }
      }
    }
    // The next observation (or the final refusal) starts with a Pod list.
    // Attribute any intervening log read to the case that issued it.
    assert.equal(actual.shift(), listPods, label);
  }
  assert.deepEqual(actual, []);
});

test("the Actions smoke command reports no retirement waits when image setup is missing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-retirement-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../../scripts/ci/first-agent-smoke.ts", import.meta.url));
  const output = join(directory, "output");
  const env = {
    GITHUB_ACTIONS: "true",
    RUNNER_TEMP: directory,
    OCC_FIRST_AGENT_SMOKE_DIRECTORY: directory,
  };
  // The empty work directory fails before retirement. An unwritable Actions output
  // must preserve the original diagnostic and exit code as well as the v2 timing report.
  for (const sink of [output, directory]) {
    await rm(join(directory, "first-agent-smoke-timing-v2.json"), { force: true });
    const command = spawnSync(process.execPath, [script, "run"], {
      encoding: "utf8",
      env: { ...env, GITHUB_OUTPUT: sink },
      timeout: 10_000,
    });
    assert.ifError(command.error);
    assert.equal(command.status, 1);
    assert.match(command.stderr, /first-agent-smoke: Error: Run .* images.* first/);
    assert.doesNotMatch(
      command.stderr + command.stdout,
      /::notice title=First Agent Smoke retirement wait::/,
    );
    assert.deepEqual(
      JSON.parse(await readFile(join(directory, "first-agent-smoke-timing-v2.json"), "utf8")),
      { version: 2, rows: [] },
    );
  }
  assert.equal(
    await readFile(output, "utf8"),
    'retirement-notices={"status":"unreached","completed":0,"rows":[]}\n',
  );
});

function runSmokeWithInstaller(installer: string, directory: string, env: NodeJS.ProcessEnv) {
  const script = fileURLToPath(new URL("../../scripts/ci/first-agent-smoke.ts", import.meta.url));
  // Substitute the absolute checkout CLI without modifying the checkout's bin/occ.
  const preload = `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
os.networkInterfaces = () => ({ lo: [{ family: "IPv4", address: "127.0.0.1" }] });
globalThis.fetch = () => { throw new Error("Unexpected API call before installation checks completed"); };
const spawn = childProcess.spawn;
childProcess.spawn = (command, args, options) =>
  spawn(command.endsWith("/bin/occ") ? ${JSON.stringify(installer)} : command, args, options);
syncBuiltinESMExports();`;
  const args = ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, script, "run"];
  const child = spawnSync(process.execPath, args, {
    encoding: "utf8",
    env: { ...env, OCC_FIRST_AGENT_SMOKE_DIRECTORY: directory, PATH: directory },
    timeout: 10_000,
  });
  assert.ifError(child.error);
  return child;
}

test("smoke stops after Local Setup if the channel proxy bridge is unavailable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-bridge-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const installer = await writeCommand(
    directory,
    "occ",
    `import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.OCC_DEVELOPMENT_STATE_DIRECTORY;
mkdirSync(dir, { recursive: true });
const keyPath = join(dir, "key");
writeFileSync(keyPath, JSON.stringify({ data: { key: "unused" } }));
writeFileSync(join(dir, "state.json"), JSON.stringify({ cluster: "selected", apiPort: 3000, keyPath }));`,
    { interpreter: process.execPath },
  );
  for (const [response, reason] of [
    ['[{"IPAM":{"Config":[]}}]', /local IPv4 gateway/],
    ['[{"IPAM":{"Config":[{"Gateway":"192.0.2.1"}]}}]', /local IPv4 gateway/],
    ["private-inspect-output", /Cannot inspect the k3d bridge/],
  ] as const) {
    const log = join(directory, "docker.log");
    await writeCommand(directory, "docker", `echo '${response}'`, { log });
    const child = runSmokeWithInstaller(installer, directory, {
      OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY: directory,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, reason);
    assert.match(child.stderr, /Linux Docker host/);
    assert.doesNotMatch(child.stdout + child.stderr, /private-inspect-output/);
    assert.deepEqual(await commandCalls(log), ["network inspect k3d-selected"]);
    await rm(log);
  }
});

test("the smoke installer reads a complete saved image selection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-images-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const installer = await writeCommand(
    directory,
    "occ",
    `import assert from "node:assert/strict";
assert.deepEqual(process.argv.slice(2), ["dev", "up"]);
console.log(JSON.stringify(Object.fromEntries(
  JSON.parse(process.env.IMAGE_KEYS).map(key => [key, process.env[key]])
)));
console.error("INSTALLER_OBSERVED");
process.exit(71);`,
    { interpreter: process.execPath },
  );
  const image = (name: string, digest: string) =>
    `127.0.0.1:15012/oce-smoke/${name}@sha256:${digest.repeat(64)}`;
  const withoutOptional = {
    OCC_DEVELOPMENT_CONTROLLER_IMAGE: image("controller", "2"),
    OCC_KUBERNETES_RUNTIME_IMAGE: image("runtime", "3"),
    OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY: join(directory, "model"),
  };
  const missingProvider = {
    ...withoutOptional,
    OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER: "oce-smoke-s12-registry",
    OCC_DEVELOPMENT_POSTGRES_IMAGE: image("postgres", "1"),
  };
  const saved = {
    ...missingProvider,
    OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE: `oce-smoke-s12-model-provider:${"b".repeat(40)}`,
  };
  const stale = {
    ...saved,
    OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE: `oce-smoke-s11-model-provider:${"a".repeat(40)}`,
  };
  const installerDefaults = {
    OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY: saved.OCC_FIRST_AGENT_SMOKE_MODEL_DIRECTORY,
    OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE: saved.OCC_FIRST_AGENT_SMOKE_PROVIDER_IMAGE,
  };
  const path = join(directory, "images.json");
  for (const { label, file, inputs, expected } of [
    { label: "stale provider", file: saved, inputs: stale, expected: saved },
    { label: "missing provider", file: saved, inputs: missingProvider, expected: saved },
    {
      label: "optional fields absent in saved selection",
      file: withoutOptional,
      inputs: stale,
      expected: withoutOptional,
    },
    { label: "environment only", file: undefined, inputs: stale, expected: stale },
    {
      label: "installer default images",
      file: undefined,
      inputs: installerDefaults,
      expected: installerDefaults,
    },
  ]) {
    if (file) {
      await writeFile(path, JSON.stringify(file));
    } else {
      await rm(path, { force: true });
    }
    const child = runSmokeWithInstaller(installer, directory, {
      ...inputs,
      IMAGE_KEYS: JSON.stringify(Object.keys(saved)),
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /dev up exited 71\nINSTALLER_OBSERVED/);
    const selections = child.stdout.match(/^\[dev-up\] (\{.*\})$/gm) ?? [];
    assert.deepEqual(
      selections.map((line) => JSON.parse(line.slice("[dev-up] ".length))),
      [expected],
      label,
    );
  }
});

test("chat proof accepts the deterministic assistant answer", () => {
  for (const content of [chatNonce, ` \t${chatNonce}\r\n`]) {
    assertChatReply({ ...validChatReply, content }, chatNonce, "embedded");
  }
});

test("chat proof rejects a prompt echo, missing role, and other non-assistant replies", () => {
  const prompt = `Reply with exactly this nonce and no other text: ${chatNonce}`;
  for (const role of ["user", undefined, "tool"]) {
    assert.throws(
      () => assertChatReply({ ...validChatReply, role }, chatNonce, "embedded"),
      /reply was not an assistant message/,
    );
  }
  for (const content of [prompt, `Answer: ${chatNonce}`, `${chatNonce} extra`]) {
    assert.throws(
      () => assertChatReply({ ...validChatReply, content }, chatNonce, "embedded"),
      /assistant reply did not equal the nonce/,
    );
  }
});

test("chat proof still requires HTTP success and the current nonce as text", () => {
  assert.throws(() => assertChatReply({ ...validChatReply, status: 503 }, chatNonce, "embedded"), {
    actual: 503,
    expected: 200,
  });
  assert.throws(() => assertChatReply({}, chatNonce, "embedded"), /before an HTTP response/);
  assert.throws(
    () => assertChatReply({ status: 200, invalidResponse: true }, chatNonce, "embedded"),
    /unreadable response/,
  );
  for (const content of ["OCE_SMOKE_previous", undefined, [chatNonce]]) {
    assert.throws(
      () => assertChatReply({ ...validChatReply, content }, chatNonce, "embedded"),
      /assistant reply did not equal the nonce/,
    );
  }
});

test("smoke API sends its key only to the selected controller origin", async (t) => {
  const requests: Array<[string | undefined, string | string[] | undefined]> = [];
  const port = await listen(
    t,
    createServer((request, response) => {
      requests.push([request.url, request.headers["x-api-key"]]);
      response.end('{"data":"ok"}');
    }),
  );
  const host = "127.0.0.1:" + port;
  const key = "synthetic-smoke-key";
  assert.equal(await createApi("http://" + host, key)("GET", "/namespaces"), "ok");
  const other = createApi("http://127.0.0.1:1", key);
  await assert.rejects(other("GET", "//" + host + "/unexpected"), /outside the controller origin/);
  assert.deepEqual(requests, [["/namespaces", key]]);
});

test("smoke API refuses a redirect instead of resending its key", async (t) => {
  const requests: Array<[string | undefined, string | string[] | undefined]> = [];
  const serve = async (handler: RequestListener) =>
    "http://127.0.0.1:" + (await listen(t, createServer(handler)));
  const elsewhere = await serve((request, response) => {
    requests.push([request.url, request.headers["x-api-key"]]);
    response.end('{"data":"ok"}');
  });
  const controller = await serve((request, response) => {
    response.writeHead(307, { location: elsewhere + "/collected" }).end();
  });
  await assert.rejects(
    createApi(controller, "synthetic-smoke-key")("GET", "/namespaces"),
    /^Error: GET \/namespaces: fetch failed: .*unexpected redirect$/,
  );
  assert.deepEqual(requests, []);
});

for (const responseType of ["chat", "chat_stream"] as const) {
  test(`smoke API sends ${responseType} only once on HTTP 421`, async (t) => {
    let requests = 0;
    const received: string[] = [];
    const port = await listen(
      t,
      createServer((request, response) => {
        requests += 1;
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          received.push(Buffer.concat(chunks).toString("utf8"));
          response.writeHead(421).end("{}");
        });
      }),
    );
    const body = {
      user: "smoke",
      messages: [{ role: "user", content: "café" }],
      ...(responseType === "chat_stream" ? { stream: true } : {}),
    };
    const api = createApi(`http://127.0.0.1:${port}`, "synthetic-smoke-key");
    await assert.rejects(
      api("POST", "/agents/agt_fixture/chat", body, {
        response: responseType,
        expectedStatus: 200,
        signal: AbortSignal.timeout(5_000),
      }),
      { actual: 421, expected: 200 },
    );
    assert.equal(requests, 1);
    assert.deepEqual(received, [JSON.stringify(body)]);
  });
}

test("smoke API preserves an HTTP chat stream and its request ID", async (t) => {
  const stream = 'data: {"id":"chatcmpl_fixture"}\n\ndata: [DONE]\n\n';
  const port = await listen(
    t,
    createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "x-request-id": "req_fixture",
      });
      response.write(stream.slice(0, 8));
      response.end(stream.slice(8));
    }),
  );
  const result = await createApi(`http://127.0.0.1:${port}`, "synthetic-smoke-key")(
    "POST",
    "/agents/agt_fixture/chat",
    { stream: true },
    { response: "chat_stream", expectedStatus: 200, signal: AbortSignal.timeout(5_000) },
  );
  assert.deepEqual(result, { body: stream, requestId: "req_fixture" });
});

registerInstalledGitTransportCase();

function virtualClock() {
  let elapsed = 0;
  function sleep<T = void>(ms?: number, value?: T): Promise<T>;
  async function sleep(ms = 0, value?: unknown): Promise<unknown> {
    elapsed += ms;
    return value;
  }
  return {
    now: () => elapsed,
    sleep,
    advance: (ms: number) => {
      elapsed += ms;
    },
  };
}

const agentPath = "/namespaces/smoke/agents/embedded";
const deploymentPath = `${agentPath}/deployments/${revision}`;
const pairedReads = [`GET ${deploymentPath}`, `GET ${agentPath}`];
const failed = { status: "failed", error: { code: "REVISION_STOPPED" } };
const terminalMessage = 'embedded: deployment failed {"code":"REVISION_STOPPED"}';
const smokeKey = "synthetic-smoke-key";

async function controller(t: TestContext, handler: RequestListener) {
  return createApi(`http://127.0.0.1:${await listen(t, createServer(handler))}`, smokeKey);
}

function poll(api: ReturnType<typeof createApi>, clock?: ReturnType<typeof virtualClock>) {
  const reads: string[] = [];
  const stack = {
    namespaceId: "smoke",
    api(method: string, path: string) {
      reads.push(`${method} ${path}`);
      return api(method, path);
    },
  };
  return { reads, outcome: waitForDeployment(stack, "embedded", revision, "embedded", clock) };
}

const active = { activeRevisionId: revision };
const succeeded = { status: "succeeded" };

// Each endpoint consumes its own response sequence, regardless of HTTP arrival order.
async function scriptedController(
  t: TestContext,
  deployments: readonly unknown[],
  agents: readonly unknown[],
) {
  const requests: string[] = [];
  const replies = new Map([
    [deploymentPath, [...deployments]],
    [agentPath, [...agents]],
  ]);
  const send = await controller(t, async (req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers["x-api-key"]}`);
    const reply = await replies.get(req.url!)?.shift();
    if (reply === "lost") {
      req.socket.destroy();
    } else if (reply === "truncated") {
      res.writeHead(200, { "content-length": 100, connection: "close" }).end("{");
    } else if (reply === "invalid") {
      res.end("{");
    } else if (typeof reply === "number") {
      res.writeHead(reply).end('{"error":{"code":"UNAVAILABLE","message":"UND_ERR_SOCKET"}}');
    } else {
      res.end(JSON.stringify({ data: reply }));
    }
  });
  const inFlight: Promise<unknown>[] = [];
  const api = (method: string, path: string) => {
    const read = send(method, path);
    inFlight.push(read);
    return read;
  };
  return { api, requests, inFlight };
}

for (const [name, deployments, agents, expected] of [
  ["deployment retry", ["lost", succeeded], [active], null],
  ["Agent retry", [succeeded], ["lost", active], null],
  ["persistent socket loss", [succeeded], ["lost", "lost"], /UND_ERR_SOCKET/],
  [
    "loss in a later poll",
    [succeeded, succeeded],
    ["lost", { activeRevisionId: null }, "lost"],
    /UND_ERR_SOCKET/,
  ],
  ["unauthorized", [succeeded], [401], /HTTP 401/],
  ["unavailable", [succeeded], [503], /HTTP 503/],
  ["non-JSON", [succeeded], ["invalid"], /HTTP 200 without JSON/],
  ["truncated body", [succeeded], ["truncated"], /terminated/],
] as const) {
  test(`deployment poll over HTTP: ${name}`, async (t) => {
    const { api, requests, inFlight } = await scriptedController(t, deployments, agents);
    if (expected) {
      await assert.rejects(poll(api, virtualClock()).outcome, expected);
    } else {
      await poll(api).outcome;
    }
    await Promise.allSettled(inFlight);
    const sent = [...deployments.map(() => pairedReads[0]), ...agents.map(() => pairedReads[1])];
    assert.deepEqual(requests.sort(), sent.map((read) => `${read} ${smokeKey}`).sort());
  });
}

for (const when of ["before", "during"] as const) {
  test(`deployment poll handles cancellation ${when} the lost-socket retry`, async (t) => {
    const parent = new AbortController();
    const cancelled = new Error("deployment wait cancelled");
    const deploymentRead = Promise.withResolvers<void>();
    const retryClosed = Promise.withResolvers<void>();
    const reads: string[] = [];
    let agentReads = 0;
    const send = await controller(t, async (req, res) => {
      if (req.url === deploymentPath) {
        res.end(JSON.stringify({ data: succeeded }));
        return;
      }
      // Finish the sibling GET first. Only the Agent GET can report the cancellation.
      await deploymentRead.promise;
      agentReads += 1;
      if (agentReads === 1) {
        req.socket.destroy();
        return;
      }
      // Hold the retry open. Cancellation must close its socket without a server response.
      res.once("close", () => retryClosed.resolve());
      parent.abort(cancelled);
    });
    const api: typeof send = async (method, path, body, options) => {
      reads.push(`${method} ${path}`);
      try {
        const reply = await send(method, path, body, options);
        if (path === deploymentPath) {
          deploymentRead.resolve();
        }
        return reply;
      } catch (error) {
        if (when === "before" && path === agentPath) {
          // The first socket has already failed, but the poll has not chosen to retry.
          parent.abort(cancelled);
        }
        throw error;
      }
    };
    const outcome = waitForDeployment(
      { namespaceId: "smoke", api },
      "embedded",
      revision,
      "embedded",
      {
        signal: parent.signal,
      },
    );
    if (when === "before") {
      await assert.rejects(within(outcome, "stop before retry", 3_000), /UND_ERR_SOCKET/);
      assert.deepEqual(reads, pairedReads);
      assert.equal(agentReads, 1);
    } else {
      await assert.rejects(
        within(outcome, "cancel the outstanding retry", 3_000),
        (error) => error instanceof Error && error.cause === cancelled,
      );
      await within(retryClosed.promise, "close the cancelled retry socket", 3_000);
      assert.deepEqual(reads, [...pairedReads, pairedReads[1]]);
      assert.equal(agentReads, 2);
    }
  });
}

test("lost proxy updates and deployment submissions are never replayed", async (t) => {
  const writes: string[] = [];
  const api = await controller(t, (req) => {
    writes.push(`${req.method} ${req.url}`);
    req.socket.destroy();
  });
  await assert.rejects(api("PATCH", agentPath, { networkProxy: null }), /UND_ERR_SOCKET/);
  await assert.rejects(api("POST", `${agentPath}/deploy`), /UND_ERR_SOCKET/);
  assert.deepEqual(writes, [`PATCH ${agentPath}`, `POST ${agentPath}/deploy`]);
});

for (const [elapsed, logDelay] of [
  [599_999, 1],
  [599_999, 2],
  [600_000, 1],
  [600_001, 1],
] as const) {
  test(`deployment poll checks its deadline before retrying a socket lost at ${elapsed}ms (log takes ${logDelay}ms)`, async (t) => {
    const clock = virtualClock();
    const events: string[] = [];
    let socket: unknown;
    const { api } = await scriptedController(t, [succeeded], ["lost", active]);
    const original = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
      if (typeof chunk === "string") {
        events.push(chunk);
        clock.advance(logDelay);
        throw new Error("logger unavailable");
      }
      return original(chunk);
    });
    const { outcome, reads } = poll((method, path) => {
      events.push(`send ${clock.now()}`);
      return api(method, path).catch((error: unknown) => {
        socket = error;
        clock.advance(elapsed);
        throw error;
      });
    }, clock);
    if (elapsed < 600_000) {
      if (logDelay === 2) {
        await assert.rejects(outcome, /Timed out waiting for embedded revision/);
      } else {
        await outcome;
      }
      assert.deepEqual(reads, [...pairedReads, pairedReads[1]]);
      assert.deepEqual(events, [
        "send 0",
        "send 0",
        "send 599999",
        "[first-agent-smoke] deployment wait retrying Agent GET after UND_ERR_SOCKET\n",
      ]);
    } else {
      await assert.rejects(outcome, (error) => error === socket);
      assert.deepEqual(reads, pairedReads);
      assert.deepEqual(events, ["send 0", "send 0"]);
    }
    assert.ok(socket instanceof Error);
    assert.match(socket.message, /UND_ERR_SOCKET/);
  });
}

for (const failure of ["late 503", "late socket", "concurrent socket"]) {
  test(`deployment poll reports the terminal revision with ${failure} on the Agent read`, async (t) => {
    const release = Promise.withResolvers<void>();
    const first =
      failure === "concurrent socket"
        ? "lost"
        : release.promise.then(() => (failure === "late 503" ? 503 : "lost"));
    const { api, inFlight } = await scriptedController(t, [failed], [first, active]);
    const { reads, outcome } = poll(api);
    const diagnostic = outcome.catch((error: Error) => error.message);
    try {
      assert.deepEqual(reads, pairedReads);
      await inFlight[0];
      // The poll must settle before we release the other HTTP response.
      await drainTurn();
      assert.equal(await Promise.race([diagnostic, Promise.resolve("pending")]), terminalMessage);
    } finally {
      release.resolve();
      await Promise.allSettled(inFlight);
    }
    await drainTurn();
    assert.equal(await diagnostic, terminalMessage);
    const agentRead = inFlight[1];
    assert.ok(agentRead);
    if (failure === "late 503") {
      await assert.rejects(agentRead, {
        message: `GET ${agentPath}: HTTP 503 {"code":"UNAVAILABLE","message":"UND_ERR_SOCKET"}`,
      });
    } else {
      await assert.rejects(agentRead, /UND_ERR_SOCKET/);
    }
    // Only a socket lost before terminal observation can already have started a retry.
    if (failure === "concurrent socket" && reads.length === 3) {
      assert.deepEqual(reads, [...pairedReads, pairedReads[1]]);
    } else {
      assert.deepEqual(reads, pairedReads);
    }
  });
}

test("deployment poll closes the retry window when either read fails", async (t) => {
  const api = await controller(t, (req) => req.socket.destroy());
  const socket = await api("GET", agentPath).catch((error: unknown) => error);
  assert.ok(socket instanceof Error);
  assert.match(socket.message, /UND_ERR_SOCKET/);
  const hard = new Error("controller refused the read");
  const reject = () => Promise.reject(hard);
  const lateSocket = () =>
    Promise.resolve().then(() => {
      throw socket;
    });
  const agent = Promise.withResolvers<unknown>();
  const terminal = () =>
    Promise.resolve({
      get status() {
        // Reject the sibling before the outer wait has settled.
        agent.reject(socket);
        return "failed";
      },
      error: failed.error,
    });
  const throwHard = () => {
    throw hard;
  };
  for (const [deploymentRead, agentRead, expected] of [
    [reject, () => Promise.reject(socket), hard],
    [reject, lateSocket, hard],
    [lateSocket, reject, hard],
    [() => Promise.reject(socket), throwHard, hard],
    [lateSocket, throwHard, hard],
    [terminal, () => agent.promise, terminalMessage],
  ] as const) {
    const { reads, outcome } = poll((_method, path) =>
      path === agentPath ? agentRead() : deploymentRead(),
    );
    const result = outcome.catch((error: Error) => (expected === hard ? error : error.message));
    await drainTurn();
    assert.equal(await Promise.race([result, Promise.resolve("pending")]), expected);
    assert.deepEqual(reads, pairedReads);
  }
});

test("deployment poll reports the first of two reads that reject in the same turn", async () => {
  for (const deploymentFirst of [true, false]) {
    const deployment = Promise.withResolvers<unknown>();
    const agent = Promise.withResolvers<unknown>();
    const { outcome, reads } = poll((_method, path) =>
      path === deploymentPath ? deployment.promise : agent.promise,
    );
    const [first, second] = deploymentFirst ? [deployment, agent] : [agent, deployment];
    const hard = new Error("first read failed");
    first.reject(hard);
    second.reject(new Error("second read failed"));
    await assert.rejects(outcome, (error) => error === hard);
    assert.deepEqual(reads, pairedReads);
  }
});

for (const first of ["rejected", "synchronous", "already rejected"]) {
  test(`deployment poll preserves the earlier Agent error (${first})`, async () => {
    const deployment = Promise.withResolvers<unknown>();
    const agent = Promise.withResolvers<unknown>();
    const hard = new Error("Agent read failed");
    const { outcome, reads } = poll((_method, path) => {
      if (path === deploymentPath) {
        return first === "already rejected" ? Promise.resolve(failed) : deployment.promise;
      }
      if (first === "synchronous") {
        throw hard;
      }
      return first === "already rejected" ? Promise.reject(hard) : agent.promise;
    });
    const result = outcome.catch((error: unknown) => error);
    if (first === "rejected") {
      agent.reject(hard);
    }
    try {
      await drainTurn();
      assert.equal(await Promise.race([result, Promise.resolve("pending")]), hard);
    } finally {
      if (first === "rejected") {
        deployment.reject(new Error("later deployment read failed"));
      } else {
        deployment.resolve(failed);
      }
      // Give Node a turn to report an unhandled rejection from the losing read.
      await drainTurn();
    }
    assert.deepEqual(reads, pairedReads);
  });
}

test("deployment poll requires the active revision and enforces its original deadline", async () => {
  const otherRevision = "rev_00000000-0000-4000-8000-000000000002";
  for (const latency of [1_500, 3_000]) {
    const clock = virtualClock();
    const finalStarts: string[] = [];
    const { outcome } = poll(async (method, path) => {
      const start = clock.now();
      const finalPoll = start >= 598_000;
      if (finalPoll) {
        finalStarts.push(`${method} ${path} at ${start}`);
        await Promise.resolve();
        clock.advance(Math.max(0, start + latency - clock.now()));
      }
      // Only the last poll sees the right active revision and success together.
      if (path === agentPath) {
        return { activeRevisionId: start === 0 || finalPoll ? revision : otherRevision };
      }
      assert.equal(path, deploymentPath);
      return { status: start === 0 ? "queued" : "succeeded" };
    }, clock);
    if (latency === 1_500) {
      await outcome;
    } else {
      await assert.rejects(outcome, {
        message: `Timed out waiting for embedded revision ${revision}: ${JSON.stringify({ deployment: "succeeded", active: revision })}`,
      });
    }
    assert.equal(clock.now(), 598_000 + latency);
    assert.deepEqual(
      [...finalStarts].sort(),
      pairedReads.map((read) => `${read} at 598000`).sort(),
    );
  }
});

function stoppedAt(clock: Pick<ReturnType<typeof virtualClock>, "now">, time: number) {
  return async () => ({
    desiredRuntimeState: "stopped",
    activeRevisionId: clock.now() < time ? revision : undefined,
    status: "active",
  });
}

test("stop observation accepts a fast shutdown and checks Pods afterward", async () => {
  const clock = virtualClock();
  let podReads = 0;
  await observeAgentStop(
    "embedded",
    stoppedAt(clock, 20_000),
    async () => {
      podReads += 1;
      return [];
    },
    clock,
  );
  assert.equal(clock.now(), 20_000);
  assert.equal(podReads, 1);
});

test("default stop observation covers the selected gateway grace", async () => {
  const clock = virtualClock();
  await observeAgentStop(
    "embedded",
    stoppedAt(clock, GATEWAY_STOP_TIMEOUT_MS - 15_000),
    async () => [],
    clock,
  );
  assert.ok(clock.now() > 300_000);
  assert.ok(clock.now() < GATEWAY_STOP_TIMEOUT_MS);
});

test("the second stop can wait behind the serial worker's first gateway drain", async () => {
  const clock = virtualClock();
  const activeClears = 2 * (GATEWAY_STOP_TIMEOUT_MS - 15_000);
  let observedPods = false;
  await observeAgentStop(
    "codex",
    stoppedAt(clock, activeClears),
    async () => {
      observedPods = true;
      return clock.now() < activeClears + 8_000 ? [{}] : [];
    },
    clock,
  );
  assert.equal(clock.now(), activeClears + 8_000);
  assert.ok(observedPods);
  assert.ok(clock.now() < STOP_PHASE_TIMEOUT_MS);
});

test("an explicit shorter deadline is authoritative and does not start a later Pod read", async () => {
  const clock = virtualClock();
  let podReads = 0;
  await assert.rejects(
    observeAgentStop(
      "embedded",
      stoppedAt(clock, 1_500),
      async () => {
        podReads += 1;
        return [];
      },
      { ...clock, timeout: 1_000 },
    ),
    /Timed out waiting for embedded to stop/,
  );
  assert.equal(clock.now(), 1_000);
  assert.equal(podReads, 0);
});

test("permanent nonconvergence retains the active-pointer assertion and bounded state", async () => {
  const clock = virtualClock();
  await assert.rejects(
    observeAgentStop("embedded", stoppedAt(clock, Infinity), async () => [], clock),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /active-revision/);
      assert.match(error.message, /elapsedMs/);
      assert.ok(error.message.includes(revision));
      return true;
    },
  );
  assert.equal(clock.now(), STOP_PHASE_TIMEOUT_MS);
});

test("a desired-state reversal fails without accepting an empty active pointer", async () => {
  const clock = virtualClock();
  let podReads = 0;
  await assert.rejects(
    observeAgentStop(
      "embedded",
      async () => ({ desiredRuntimeState: "running" }),
      async () => {
        podReads += 1;
        return [];
      },
      clock,
    ),
    /desired state changed while stopping/,
  );
  assert.equal(podReads, 0);
});

test("an empty active pointer does not accept remaining Pods", async () => {
  const clock = virtualClock();
  await assert.rejects(
    observeAgentStop("embedded", stoppedAt(clock, 0), async () => [{}], {
      ...clock,
      timeout: 5_000,
    }),
    /"phase":"pods".*"remainingPods":1/,
  );
  assert.equal(clock.now(), 5_000);
});

test("both observation stages share the explicit deadline", async () => {
  const clock = virtualClock();
  await assert.rejects(
    observeAgentStop(
      "embedded",
      stoppedAt(clock, 8_000),
      async () => (clock.now() < 12_000 ? [{}] : []),
      { ...clock, timeout: 10_000 },
    ),
    /Pods to terminate/,
  );
  assert.equal(clock.now(), 10_000);
});

test("invalid bounds fail before any observation", async () => {
  for (const timeout of [0, -1, Infinity, NaN, 1.5, null]) {
    let reads = 0;
    // Pass invalid values unchanged across the untyped smoke-script boundary.
    const observation: unknown = Reflect.apply(observeAgentStop, undefined, [
      "embedded",
      async () => {
        reads += 1;
      },
      async () => [],
      { timeout },
    ]);
    assert.ok(observation instanceof Promise);
    await assert.rejects(observation, /positive finite integer/);
    await assert.rejects(
      waitFor(
        "invalid",
        async () => {
          reads += 1;
        },
        timeout,
      ),
      /positive finite integer/,
    );
    assert.equal(reads, 0);
  }
});

test("an observation that returns after its explicit deadline cannot report success", async () => {
  const clock = virtualClock();
  await assert.rejects(
    waitFor(
      "late",
      async () => {
        clock.advance(1_001);
        return { done: true };
      },
      1_000,
      clock,
    ),
    /Timed out waiting for late/,
  );
});

test("platform diagnostics identify a failed init stage even when bootstrap logs are unavailable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-init-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeCommand(directory, "docker", "echo provider-ok");
  // Reproduce kubectl returning partial stdout, then failing on the waiting bootstrap.
  await writeCommand(
    directory,
    "kubectl",
    `
shift 4
if [ "$1 $2 $3" = "-n platform logs" ] && [ "$SMOKE_INIT_REPORTED" != yes ]; then
  echo "platform logs requested before init report" >&2
  exit 3
fi
case "$*" in
  "get pods -A -o wide") echo pods-ok ;;
  "get events -A -o json") echo '{"items":[]}' ;;
  "-n platform get pods -o jsonpath="*) echo "init-failed healthy" ;;
  "-n platform get pods -o json")
    if [ "$SMOKE_LIST" = fail ]; then echo private-sentinel >&2; exit 1; fi
    printf '%s' "$SMOKE_LIST" ;;
  "-n platform logs init-failed --all-containers --tail 200")
    echo private-sentinel
    echo "BadRequest: bootstrap is waiting to start: PodInitializing" >&2
    exit 1 ;;
  "-n platform logs healthy --all-containers --tail 200") echo app-ok ;;
  *) exit 2 ;;
esac
`,
  );
  const stack = {
    directory,
    keyPath: "",
    kubeconfig: "fixture",
    context: "fixture",
    origin: "http://127.0.0.1",
    state: { keyPath: "", cluster: "fixture", apiPort: 0, platformNamespace: "platform" },
    api: async () => assert.fail("unexpected API request"),
  };
  const collect = async (list: string) => {
    const lines: string[] = [];
    const capture = (chunk: string) => {
      lines.push(chunk);
      // Each kubectl inherits the flag at launch, even if its output is printed later.
      if (chunk.includes(" init stage=")) {
        process.env.SMOKE_INIT_REPORTED = "yes";
      }
      return true;
    };
    const stdout = t.mock.method(process.stdout, "write", capture);
    const stderr = t.mock.method(process.stderr, "write", capture);
    try {
      await withEnvironment(
        { PATH: commandPath(directory), SMOKE_LIST: list, SMOKE_INIT_REPORTED: "no" },
        () => diagnostics(stack),
      );
    } finally {
      stdout.mock.restore();
      stderr.mock.restore();
    }
    const output = lines.join("");
    assert.doesNotMatch(output, /private-sentinel/);
    assert.doesNotMatch(output, /platform logs requested before init report/);
    return output;
  };
  const terminated = (exitCode: number | string, reason: string) => ({
    terminated: { exitCode, reason, message: "private-sentinel" },
  });
  const initPod = (name: string, initContainerStatuses: unknown[]) => ({
    metadata: { name, labels: { "app.kubernetes.io/component": "initialization" } },
    spec: { containers: [{ args: ["private-sentinel"], env: [{ value: "private-sentinel" }] }] },
    status: {
      initContainerStatuses,
      containerStatuses: [{ name: "bootstrap", state: { waiting: { reason: "PodInitializing" } } }],
    },
  });
  for (const [stage, code, reason, shown] of [
    ["migration", 17, "Error", "Error"],
    ["installation-check", 137, "OOMKilled", "OOMKilled"],
    ["migration", 2, "Error\n::error::private-sentinel", "unknown"],
  ] as const) {
    const output = await collect(
      JSON.stringify({
        items: [
          initPod("pending", [
            { name: "installation-check", state: terminated(0, "Completed") },
            { name: "migration", state: { waiting: {} }, lastState: terminated(8, "Error") },
          ]),
          initPod("init-failed", [{ name: stage, state: terminated(code, reason) }]),
          initPod("invalid", [
            { name: "private-sentinel", state: terminated(9, "Error") },
            { name: "migration", state: terminated("private-sentinel", "Error") },
          ]),
          { metadata: { name: "healthy" }, status: { phase: "Running" } },
        ],
      }),
    );
    assert.match(output, /bootstrap is waiting to start: PodInitializing/);
    assert.match(output, /platform Pod healthy logs\napp-ok/);
    assert.deepEqual(
      output.split("\n").filter((line) => line.includes(" init stage=")),
      [
        `----- platform Pod init-failed init stage=${stage} state=terminated exitCode=${code} reason=${shown}`,
      ],
    );
  }
  for (const invalid of ["{private-sentinel", "fail"]) {
    assert.match(await collect(invalid), /platform Pods unavailable/);
  }
});

test("failed diagnostic reads return a fixed marker without exposing or throwing the error", async () => {
  const state = await agentStopDiagnostic(async () => {
    throw new Error("synthetic-private-value");
  });
  assert.deepEqual(state, { phase: "agent-state", unavailable: true });
  assert.ok(!JSON.stringify(state).includes("synthetic-private-value"));
});

test("diagnostics project only fixed lifecycle fields", async () => {
  assert.deepEqual(
    await agentStopDiagnostic(async () => ({
      desiredRuntimeState: "stopped",
      activeRevisionId: revision,
      status: "active",
      unrelated: "synthetic-private-value",
    })),
    {
      phase: "agent-state",
      desiredRuntimeState: "stopped",
      activeRevisionId: revision,
      status: "active",
    },
  );
  const invalid = await agentStopDiagnostic(async () => ({
    desiredRuntimeState: "synthetic-private-value",
    activeRevisionId: "synthetic-private-value",
    status: "synthetic-private-value",
  }));
  assert.deepEqual(invalid, {
    phase: "agent-state",
    desiredRuntimeState: "unknown",
    activeRevisionId: "invalid",
    status: "unknown",
  });
});

test("a stopped gateway summary names its shutdown outcome and every clean-close receipt", () => {
  // Raw container lines, as kubectl logs returns them.
  const line = (subsystem: string, message: string) =>
    JSON.stringify({ level: "info", subsystem, message });
  assert.equal(
    stoppedGatewaySummary(
      [
        line("gateway", "received SIGTERM; shutting down"),
        line("state/agent-db", "agent database clean-close receipt: active-leases"),
        line("state/agent-db", "agent database clean-close receipt: written"),
        line("gateway/shutdown", "shutdown completed cleanly in 513ms"),
      ].join("\n"),
    ),
    "shutdown completed cleanly; clean-close receipts: active-leases, written",
  );
  assert.equal(
    stoppedGatewaySummary(
      [
        line("plugins", "Local model service shutdown failed: synthetic"),
        line("gateway/shutdown", "shutdown completed in 900ms with warnings: memory-managers"),
      ].join("\n"),
    ),
    "shutdown completed with warnings; clean-close receipts: none",
  );
  assert.equal(
    stoppedGatewaySummary(line("gateway/shutdown", "shutdown failed in 12ms: plugin-registry")),
    "shutdown failed; clean-close receipts: none",
  );
  // Finding 2198's shape: the Gateway stopped, but no receipt was logged.
  assert.equal(
    stoppedGatewaySummary(line("gateway", "received SIGTERM; shutting down")),
    "shutdown not logged; clean-close receipts: none",
  );
});

// Run the real watcher with real timers and no cluster. A `k3d` stand-in on PATH
// records each lookup and fails, as it does once `occ dev up` deletes its cluster.
async function withRecordedK3d(operation: () => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-smoke-k3d-"));
  const calls = join(directory, "calls");
  await writeFile(join(directory, "k3d"), `#!/bin/sh\necho "$@" >> '${calls}'\nexit 1\n`, {
    mode: 0o755,
  });
  try {
    const started = Date.now();
    await withEnvironment({ PATH: commandPath(directory) }, operation);
    return {
      seconds: (Date.now() - started) / 1000,
      calls: await readFile(calls, "utf8").catch(() => ""),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("a successful setup stops an idle watcher at once without another capture", async () => {
  const { seconds, calls } = await withRecordedK3d(() => watchCluster()());
  // The watcher idles for 30 seconds between captures; stopping must not wait for one.
  assert.ok(seconds < 5, `stop took ${seconds}s`);
  assert.equal(calls, "");
});

test("a failed setup stops the watcher at once with one final capture", async () => {
  const { seconds, calls } = await withRecordedK3d(() => watchCluster()({ finalCapture: true }));
  // The final snapshot keeps diagnostics for the failure without the idle wait.
  assert.ok(seconds < 5, `stop took ${seconds}s`);
  const { cluster } = smokeSlotNames(process.env.OCC_FIRST_AGENT_SMOKE_SLOT);
  assert.equal(calls, `kubeconfig get ${cluster}\n`);
});

test("a successful setup stops and reaps an in-flight watcher command", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "first-agent-smoke-capture-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ready = join(directory, "capture-started");
  const completed = join(directory, "capture-completed");
  await writeFile(join(directory, "k3d"), "#!/bin/sh\nprintf 'fixture kubeconfig\\n'\n", {
    mode: 0o755,
  });
  await writeFile(
    join(directory, "kubectl"),
    "#!" +
      process.execPath +
      "\n" +
      'const fs = require("node:fs");\n' +
      'if (process.argv.includes("wide")) {\n' +
      "  fs.writeFileSync(" +
      JSON.stringify(ready + ".tmp") +
      ", String(process.pid));\n" +
      "  fs.renameSync(" +
      JSON.stringify(ready + ".tmp") +
      ", " +
      JSON.stringify(ready) +
      ");\n" +
      "  setTimeout(() => fs.writeFileSync(" +
      JSON.stringify(completed) +
      ', "done"), 3000);\n' +
      "}\n",
    { mode: 0o755 },
  );
  await withEnvironment({ PATH: commandPath(directory) }, async () => {
    const stop = watchCluster({ directory, intervalMs: 1 });
    try {
      let pid: number | undefined;
      const deadline = Date.now() + 5_000;
      while (pid === undefined && Date.now() < deadline) {
        try {
          pid = Number(await readFile(ready, "utf8"));
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      assert.ok(
        pid !== undefined && Number.isSafeInteger(pid) && pid > 0,
        "capture command started",
      );
      await stop();
      await assert.rejects(readFile(completed), { code: "ENOENT" });
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      await stop();
    }
  });
});

test("smoke slots keep CI's names at slot 0 and give other slots distinct host resources", () => {
  const ci = {
    cluster: "occ-dev-first-agent-smoke",
    registryContainer: "oce-first-agent-smoke-registry",
    registry: "127.0.0.1:5000",
    model: "oce-first-agent-smoke-model",
    subnet: "11.111.0.0/29",
    modelAddress: "11.111.0.2",
    nodeModelAddress: "11.111.0.3",
  };
  for (const unset of [undefined, "", "0"]) {
    assert.deepEqual(smokeSlotNames(unset), ci);
  }
  assert.deepEqual(smokeSlotNames("2"), {
    cluster: "occ-dev-smoke-s2",
    registryContainer: "oce-smoke-s2-registry",
    registry: "127.0.0.1:15002",
    model: "oce-smoke-s2-model",
    subnet: "11.111.0.16/29",
    modelAddress: "11.111.0.18",
    nodeModelAddress: "11.111.0.19",
  });
  assert.equal(smokeSlotNames("31").subnet, "11.111.0.248/29");
  const slots = Array.from({ length: 32 }, (_, slot) => smokeSlotNames(String(slot)));
  for (const field of Object.keys(ci) as Array<keyof typeof ci>) {
    assert.equal(new Set(slots.map((names) => names[field])).size, 32, field);
  }
});

test("a malformed or out-of-range smoke slot fails with the setting's name", () => {
  for (const value of ["-1", "32", "100", "01", "1.5", " 1", "1 ", "0x1", "one"]) {
    assert.throws(
      () => smokeSlotNames(value),
      /^Error: OCC_FIRST_AGENT_SMOKE_SLOT must be an integer from 0 to 31, got /,
      value,
    );
  }
});

test("cluster events print oldest to newest by observed instant, whatever field carries it", () => {
  const event = (
    name: string,
    times: {
      eventTime?: string;
      firstTimestamp?: string;
      lastTimestamp?: string;
      series?: { lastObservedTime: string; count: number };
    },
    count?: number,
  ) => ({
    metadata: { namespace: "occ-agent", name: `${name}.1` },
    involvedObject: { kind: "Pod", name: "harness-0" },
    type: "Normal",
    reason: name,
    message: `${name} message`,
    ...(count && { count }),
    ...times,
  });
  const second = "2026-10-23T00:00:10";
  const lines = clusterEventLines({
    items: [
      // eventTime-only writers have no lastTimestamp; --sort-by=.lastTimestamp printed them first.
      event("Newest", { eventTime: "2026-10-23T00:00:12.000001Z" }),
      event("SeriesLatest", {
        eventTime: "2026-10-23T00:00:01.000000Z",
        series: { lastObservedTime: "2026-10-23T00:00:11.500000Z", count: 4 },
      }),
      // Text order puts "10.100000Z" before "10Z"; the whole-second event is the older one.
      event("FractionalSameSecond", { eventTime: `${second}.100000Z` }),
      event(
        "WholeSecond",
        { firstTimestamp: "2026-10-23T00:00:00Z", lastTimestamp: `${second}Z` },
        3,
      ),
      event("Undated", {}),
    ],
  }).split("\n");
  assert.deepEqual(lines, [
    "unknown-time occ-agent Normal Undated Pod/harness-0: Undated message",
    `${second}Z occ-agent Normal WholeSecond Pod/harness-0 x3: WholeSecond message`,
    `${second}.100000Z occ-agent Normal FractionalSameSecond Pod/harness-0: FractionalSameSecond message`,
    "2026-10-23T00:00:11.500000Z occ-agent Normal SeriesLatest Pod/harness-0 x4: SeriesLatest message",
    "2026-10-23T00:00:12.000001Z occ-agent Normal Newest Pod/harness-0: Newest message",
  ]);
});

registerImageCases();
registerGitExpiryCase();
registerWorkspaceReadCases();
