import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as drainTurn, setTimeout as delay } from "node:timers/promises";

import {
  channelProxyDeploymentStep,
  createStepRecorder,
} from "../../scripts/ci/first-agent-smoke/process.ts";
import { createApi } from "../../scripts/ci/first-agent-smoke/setup.ts";
import {
  observeChannelProxyWorkspaceReads,
  workspaceReadSummaryLines,
} from "../../scripts/ci/first-agent-smoke/workspace-reads.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { commandCalls, commandPath, writeCommand } from "../helpers/fake-commands.ts";
import { listen } from "../helpers/listen.ts";
import { waitUntil } from "../helpers/wait-for.ts";

const initial = "channel-proxy-initial-deploy";
const move = "channel-proxy-move-deploy";
// HTTP-only cases have no usable Kubernetes namespace and must still check both Agents.
const noGatewayNamespace = "";
const namespaceId = "synthetic-namespace";
const agentId = "synthetic-agent-a";
const peerId = "synthetic-agent-b";
const key = "synthetic-api-key";
const savedEdit = "synthetic saved workspace edit\n";
const peerEdit = "synthetic peer workspace edit\n";
const peerReplacementEdit = "synthetic replacement peer workspace edit\n";
const responseDetail = "synthetic response detail";
const agentPath = `/namespaces/${namespaceId}/agents/${agentId}/workspace/files/USER.md`;
const peerPath = `/namespaces/${namespaceId}/agents/${peerId}/workspace/files/USER.md`;
const workspaceMeta = { requestId: "req_00000000-0000-4000-8000-000000000001" };
const workspaceUpdateAck = JSON.stringify({ data: { name: "USER.md" }, meta: workspaceMeta });

type ReadReply =
  | "saved"
  | "replacement"
  | "unconfirmed"
  | "lost-response"
  | "unreadable-body"
  | "mismatch"
  | "invalid-json"
  | "null-envelope"
  | "unconfirmed-invalid-json";
type PlannedRead = ReadReply | (() => Promise<ReadReply>);

async function workspaceFixture(
  t: TestContext,
  reads: PlannedRead[],
  {
    peerReads = [],
    peerPut,
    onReport,
  }: {
    peerReads?: PlannedRead[];
    peerPut?: "acknowledge" | "lose-response";
    onReport?: (line: string) => void;
  } = {},
) {
  type Request = {
    method: string | undefined;
    path: string | undefined;
    key: string | string[] | undefined;
    body?: string;
  };
  const requests: Request[] = [];
  let agentRequests = 0;
  let peerRequests = 0;
  let peerWrittenEdit: unknown;
  const port = await listen(
    t,
    createServer(async (request, response) => {
      const isPeer = request.url === peerPath;
      const received: Request = {
        method: request.method,
        path: request.url,
        key: request.headers["x-api-key"],
      };
      requests.push(received);
      if (request.method === "PUT") {
        request.setEncoding("utf8");
        let body = "";
        for await (const chunk of request) {
          body += String(chunk);
        }
        received.body = body;
        if (!isPeer || !peerPut) {
          response.writeHead(500).end(JSON.stringify({ error: { message: responseDetail } }));
          return;
        }
        peerWrittenEdit = (JSON.parse(body) as { content?: unknown }).content;
        if (peerPut === "lose-response") {
          // Apply the edit but lose its response to exercise the ambiguous outcome.
          response.destroy();
        } else {
          response.end(workspaceUpdateAck);
        }
        return;
      }
      const reply = isPeer ? peerReads[peerRequests++] : reads[agentRequests++];
      const outcome = typeof reply === "function" ? await reply() : reply;
      if (outcome === "saved" || outcome === "mismatch" || outcome === "replacement") {
        const expectedEdit = isPeer ? peerEdit : savedEdit;
        const wrongEdit = isPeer ? savedEdit : responseDetail;
        const originalContent = outcome === "saved" ? expectedEdit : wrongEdit;
        const content = outcome === "replacement" ? peerWrittenEdit : originalContent;
        response.end(
          JSON.stringify({
            data: { name: "USER.md", content },
            meta: workspaceMeta,
          }),
        );
      } else if (outcome === "lost-response") {
        response.destroy();
      } else if (outcome === "unreadable-body") {
        // Fetch receives the status, but cannot decode this plain text as gzip.
        response.writeHead(504, { "content-encoding": "gzip" }).end(responseDetail);
      } else if (outcome === "invalid-json" || outcome === "unconfirmed-invalid-json") {
        response.writeHead(outcome === "invalid-json" ? 200 : 502).end(responseDetail);
      } else if (outcome === "null-envelope") {
        response.end("null");
      } else {
        response
          .writeHead(outcome === "unconfirmed" ? 503 : 500)
          .end(JSON.stringify({ error: { message: responseDetail } }));
      }
    }),
  );
  const reports: string[] = [];
  const recorder = createStepRecorder(() => requests.length);
  const api = createApi(`http://127.0.0.1:${port}`, key);
  const recoveryResponded = Promise.withResolvers<void>();
  const peerProbeResponded = Promise.withResolvers<void>();
  const peerSaveResponded = Promise.withResolvers<void>();
  let agentReplies = 0;
  let peerReplies = 0;
  const observation = observeChannelProxyWorkspaceReads(
    recorder.smokeStep,
    {
      namespaceId,
      kubeconfig: "/synthetic/kubeconfig",
      context: "synthetic-context",
      api: async (method, path, body, options) => {
        try {
          return await api(method, path, body, options);
        } finally {
          // In the overlapping scenarios these are A's recovery and B's probe replies.
          if (path === agentPath && ++agentReplies === 3) {
            recoveryResponded.resolve();
          }
          if (path === peerPath) {
            if (method === "GET" && ++peerReplies === 2) {
              peerProbeResponded.resolve();
            }
            if (
              (method === "GET" && peerReplies === 3) ||
              (method === "PUT" && peerPut === "lose-response")
            ) {
              peerSaveResponded.resolve();
            }
          }
        }
      },
    },
    { agent: { id: agentId }, savedEdit },
    { agent: { id: peerId }, savedEdit: peerEdit, replacementEdit: peerReplacementEdit },
    {
      intervalMs: 1,
      report: (line) => {
        reports.push(line);
        onReport?.(line);
      },
    },
  );
  return {
    ...observation,
    timings: recorder.timings,
    reports,
    recoveryResponded: recoveryResponded.promise,
    peerProbeResponded: peerProbeResponded.promise,
    peerSaveResponded: peerSaveResponded.promise,
    requestCount: () => requests.length,
    assertRequests() {
      const expected = (path: string): Request => ({ method: "GET", path, key });
      const expectedPeer = peerReads.map(() => expected(peerPath));
      if (peerPut) {
        expectedPeer.splice(2, 0, {
          method: "PUT",
          path: peerPath,
          key,
          body: JSON.stringify({ content: peerReplacementEdit }),
        });
      }
      assert.deepEqual(
        requests.filter(({ path }) => path !== peerPath),
        reads.map(() => expected(agentPath)),
      );
      assert.deepEqual(
        requests.filter(({ path }) => path === peerPath),
        expectedPeer,
      );
    },
  };
}

function heldRead(t: TestContext) {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<ReadReply>();
  t.signal.addEventListener("abort", () => reply.resolve("unconfirmed"), { once: true });
  return {
    started: started.promise,
    release: reply.resolve,
    respond: () => {
      started.resolve();
      return reply.promise;
    },
  };
}

const gatewayNamespace = "synthetic-gateway-namespace";
const service = "gateway-ec7f827d0893";
const slice = {
  metadata: {
    namespace: gatewayNamespace,
    name: "synthetic-slice",
    labels: { "kubernetes.io/service-name": service },
  },
  addressType: "IPv4",
  endpoints: [{ addresses: ["192.0.2.7"], conditions: { ready: true, terminating: false } }],
};

function slices(items: unknown[], metadata = {}) {
  return JSON.stringify({
    apiVersion: "discovery.k8s.io/v1",
    kind: "EndpointSliceList",
    metadata: { resourceVersion: "101", ...metadata },
    items,
  });
}

async function gatewayReplies(t: TestContext, replies: { output: string; then?: string }[]) {
  const directory = await mkdtemp(join(tmpdir(), "smoke-endpoints-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, "calls");
  setEnvironment(t, { PATH: commandPath(directory), SMOKE_SLICES: directory });
  const cases = [];
  for (const [index, reply] of replies.entries()) {
    await writeFile(join(directory, String(index)), reply.output);
    cases.push(`${index + 1}) cat "$SMOKE_SLICES/${index}"; ${reply.then ?? "exit 0"} ;;`);
  }
  await writeCommand(
    directory,
    "kubectl",
    `if [ -d /proc/self/fd ] && ! [ /proc/self/fd/2 -ef /dev/null ]; then exit 1; fi
echo synthetic-kubectl-detail >&2
case "$(( $(wc -l < "$SMOKE_SLICES/calls") ))" in
${cases.join("\n")}
*) exit 1 ;;
esac`,
    { log: calls },
  );
  return {
    calls: () => commandCalls(calls),
    started: () =>
      waitUntil("pending EndpointSlice lookup", () => existsSync(join(directory, "pending"))),
    pid: async () => Number(await readFile(join(directory, "pending"), "utf8")),
    release: () => writeFile(join(directory, "release"), ""),
  };
}

export function registerWorkspaceReadCases() {
  test("smoke API sends one JSON PUT and fails on HTTP 421", { timeout: 5_000 }, async (t) => {
    const edit = { content: "synthetic workspace edit café 🐾\n" };
    const expectedBytes = Buffer.from(JSON.stringify(edit));
    const misdirected = { error: { message: "misdirected request" } };
    const requests: IncomingMessage[] = [];
    const chunks: Buffer[] = [];
    const server = createServer((request, response) => {
      // Record arrivals before reading the body so an empty replay also fails the test.
      requests.push(request);
      request.on("error", () => response.destroy());
      response.on("error", () => request.destroy());
      response.setHeader("content-type", "application/json");
      if (requests.length > 1) {
        request.resume();
        response.end(workspaceUpdateAck);
        return;
      }
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => response.writeHead(421).end(JSON.stringify(misdirected)));
    });
    const port = await listen(t, server);
    const api = createApi(`http://127.0.0.1:${port}`, key);
    const failure = await api("PUT", peerPath, edit).then(
      () => undefined,
      (error: unknown) => error,
    );
    // Drain connections the server accepted before counting received requests.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.ok(request);
    assert.equal(request.method, "PUT");
    assert.equal(request.url, peerPath);
    assert.equal(request.headers["x-api-key"], key);
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["content-length"], String(expectedBytes.length));
    assert.deepEqual(Buffer.concat(chunks), expectedBytes);
    assert.ok(failure instanceof Error);
    assert.equal(failure.message, `PUT ${peerPath}: HTTP 421 ${JSON.stringify(misdirected.error)}`);
  });

  test(
    "workspace reads observe paired and solo channel proxy deployments through the smoke API",
    { timeout: 5_000 },
    async (t) => {
      const recovering = heldRead(t);
      const uninterrupted = heldRead(t);
      const fixture = await workspaceFixture(
        t,
        [
          "saved",
          "unconfirmed-invalid-json",
          recovering.respond,
          "unreadable-body",
          "saved",
          "saved",
          uninterrupted.respond,
          "saved",
        ],
        { peerReads: ["saved", "saved"] },
      );
      const deployA = channelProxyDeploymentStep({
        smokeStep: fixture.step,
        context: "channel-proxy-initial-deploy-a",
      });
      const deployB = channelProxyDeploymentStep({
        smokeStep: fixture.step,
        context: "channel-proxy-initial-deploy-b",
      });
      const peer = Promise.withResolvers<string>();
      const paired = fixture.step(initial, () =>
        Promise.all([
          deployA("wait", async () => "revision-a"),
          deployB("wait", () => peer.promise),
        ]),
      );
      await recovering.started;
      peer.resolve("revision-b");
      await drainTurn();
      // A post-action request must wait for the overlapping request to finish, while
      // the existing action and its nested waits already have their normal timing rows.
      assert.equal(fixture.requestCount(), 3);
      assert.deepEqual(
        fixture.timings.map(({ phase, startMs, endMs }) => ({ phase, startMs, endMs })),
        [
          { phase: "channel-proxy-initial-deploy-a-wait", startMs: 1, endMs: 1 },
          { phase: "channel-proxy-initial-deploy-b-wait", startMs: 1, endMs: 3 },
          { phase: initial, startMs: 1, endMs: 3 },
        ],
      );
      recovering.release("saved");
      assert.deepEqual(await paired, ["revision-a", "revision-b"]);
      assert.throws(fixture.assertComplete, /did not exercise both phases/);

      const moved = Promise.withResolvers<string>();
      const solo = fixture.move(noGatewayNamespace, () => moved.promise);
      await uninterrupted.started;
      moved.resolve("moved-revision");
      await drainTurn();
      uninterrupted.release("saved");
      assert.equal(await solo, "moved-revision");
      assert.equal(await fixture.step("channel-proxy-clear-deploy", () => "clear"), "clear");
      fixture.assertComplete();
      fixture.assertRequests();
      assert.deepEqual(fixture.reports.slice(5), [
        `${move} Gateway EndpointSlices trigger=baseline-confirmed state=unknown`,
        `${move} Gateway EndpointSlices trigger=after-confirmed state=unknown`,
      ]);
      const observed =
        /^channel-proxy-initial-deploy workspace reads baselineConfirmed=1 duringConfirmed=1 duringUnconfirmed=1 duringMismatch=0 afterConfirmed=1 afterUnconfirmed=1 afterMismatch=0 firstUnconfirmedReadCompletedMs=(\d+) firstConfirmedAfterUnconfirmedReadCompletedMs=(\d+)$/;
      const offsets = observed.exec(fixture.reports[0] ?? "");
      assert.ok(offsets);
      assert.ok(Number(offsets[2]) >= Number(offsets[1]));
      const summary = workspaceReadSummaryLines(fixture.summary).join("\n");
      assert.match(summary, /when each check finished/);
      assert.match(summary, /gap between samples cannot establish continuous downtime/);
      assert.ok(summary.includes("| Joint deployment | During | 1 | 1 | 0 |"));
      assert.ok(summary.includes("| Joint deployment | After | 1 | 1 | 0 |"));
      assert.ok(summary.includes("| Solo move | During | 1 | 0 | 0 |"));
      assert.ok(
        summary.includes(
          `The previous match was the baseline before timing began. The first unconfirmed read finished at ${offsets[1]} ms. The next match finished at ${offsets[2]} ms (interval ${Number(offsets[2]) - Number(offsets[1])} ms).`,
        ),
      );
      assert.match(summary, /A \(Solo move\) — .*No unconfirmed read observed/);
      assert.ok(
        summary.includes(
          "B (A's move) — baseline confirmed. Read not attempted. Save and readback not attempted. Post-move read confirmed.",
        ),
      );
      assert.equal(
        fixture.reports[1],
        `${initial} workspace unconfirmed HTTP status during={"502":1,"unknown":0} after={"504":1,"unknown":0}`,
      );
      assert.equal(
        fixture.reports[2],
        "channel-proxy-move-deploy workspace reads baselineConfirmed=1 duringConfirmed=1 duringUnconfirmed=0 duringMismatch=0 afterConfirmed=1 afterUnconfirmed=0 afterMismatch=0 firstUnconfirmedReadCompletedMs=-1 firstConfirmedAfterUnconfirmedReadCompletedMs=-1",
      );
      assert.equal(
        fixture.reports[3],
        `${move} peer file check baselineConfirmed=1 during=not-attempted after=confirmed ` +
          "peerReadCompletedMs=-1",
      );
      assert.equal(
        fixture.reports[4],
        `${move} peer save check save=not-attempted peerSaveCompletedMs=-1`,
      );
    },
  );

  test("workspace summary marks capped offsets and omits the interval when either endpoint is capped", () => {
    const cap = 2_147_483_647;
    const counts = { confirmed: 1, unconfirmed: 1, mismatch: 0 };
    const summary = workspaceReadSummaryLines({
      [initial]: {
        during: counts,
        after: counts,
        lastMatchMs: 12,
        firstUnconfirmedMs: 13,
        nextMatchMs: cap,
      },
      [move]: {
        during: counts,
        after: counts,
        lastMatchMs: cap,
        firstUnconfirmedMs: cap,
        nextMatchMs: cap,
      },
      peer: {
        read: { outcome: "confirmed", withinAction: true, completedMs: cap },
        save: { outcome: "failed", withinAction: false, completedMs: cap },
        after: "confirmed",
      },
    }).join("\n");
    assert.ok(
      summary.includes(
        "The first unconfirmed read finished at 13 ms. The next match finished at ≥2147483647 ms (interval unavailable",
      ),
    );
    assert.ok(
      summary.includes(
        "The previous match was at ≥2147483647 ms. The first unconfirmed read finished at ≥2147483647 ms.",
      ),
    );
    assert.equal(summary.match(/unavailable \(offset capped\)/g)?.length, 2);
    assert.ok(summary.includes("Read confirmed during move at ≥2147483647 ms."));
    assert.ok(summary.includes("Save and readback failed after move (late) at ≥2147483647 ms."));
  });

  test(
    "workspace reads sample only A's Gateway Service and drain a late lookup without blocking either Agent",
    { timeout: 8_000 },
    async (t) => {
      const otherSlice = {
        ...slice,
        metadata: { ...slice.metadata, name: "synthetic-other" },
        endpoints: [
          { addresses: ["192.0.2.8"], conditions: { ready: null } },
          { addresses: ["192.0.2.9"], conditions: { ready: true, terminating: true } },
          { addresses: ["192.0.2.10"], conditions: { ready: false, terminating: null } },
        ],
      };
      const gateway = await gatewayReplies(t, [
        { output: slices([slice]) },
        {
          output: slices([]),
          then: 'echo $$ > "$SMOKE_SLICES/pending"; while [ ! -f "$SMOKE_SLICES/release" ]; do sleep 0.01; done',
        },
        { output: slices([slice, otherSlice]) },
      ]);
      const overlap = heldRead(t);
      const peer = heldRead(t);
      const fixture = await workspaceFixture(
        t,
        ["saved", "unconfirmed", "unconfirmed-invalid-json", overlap.respond, "saved"],
        {
          peerReads: ["saved", peer.respond, "saved"],
        },
      );
      const action = Promise.withResolvers<void>();
      t.signal.addEventListener("abort", () => action.resolve(), { once: true });
      let settled = false;
      const result = fixture
        .move(gatewayNamespace, () => action.promise)
        .finally(() => {
          settled = true;
        });
      // Both Agents can make progress while the first 503's lookup is still pending.
      await Promise.all([gateway.started(), overlap.started, peer.started]);
      action.resolve();
      await drainTurn();
      overlap.release("saved");
      peer.release("saved");
      await waitUntil("post-move lookup", async () => (await gateway.calls()).length >= 3);
      assert.equal(settled, false);
      await gateway.release();
      await result;
      fixture.assertRequests();
      const request =
        "--kubeconfig /synthetic/kubeconfig --context synthetic-context get --raw " +
        `/apis/discovery.k8s.io/v1/namespaces/${gatewayNamespace}/endpointslices?` +
        `labelSelector=kubernetes.io%2Fservice-name%3D${service}`;
      assert.deepEqual(await gateway.calls(), [request, request, request]);
      const [before, during, after] = fixture.reports.slice(4);
      assert.equal(
        before,
        `${move} Gateway EndpointSlices trigger=baseline-confirmed state=listed slices=1 endpoints=1 readyNonTerminating=1 readyUnset=0 terminating=0 terminatingUnset=0`,
      );
      const offsets =
        /trigger=first-unconfirmed readStatus=503 readCompletedMs=(\d+) lookupStartedMs=(\d+) lookupCompletedMs=(\d+) completion=late state=listed slices=0 endpoints=0 readyNonTerminating=0 readyUnset=0 terminating=0 terminatingUnset=0$/.exec(
          during ?? "",
        );
      assert.ok(offsets);
      assert.match(
        fixture.reports[0] ?? "",
        new RegExp(`firstUnconfirmedReadCompletedMs=${offsets[1]} `),
      );
      assert.ok(
        Number(offsets[1]) <= Number(offsets[2]) && Number(offsets[2]) <= Number(offsets[3]),
      );
      assert.equal(
        after,
        `${move} Gateway EndpointSlices trigger=after-confirmed state=listed slices=2 endpoints=4 readyNonTerminating=2 readyUnset=1 terminating=1 terminatingUnset=2`,
      );
      assert.doesNotMatch(
        fixture.reports.join("\n"),
        /synthetic|192\.0\.2\.|ec7f827d0893|USER\.md/,
      );
    },
  );

  const wrongService = { ...slice.metadata, labels: { "kubernetes.io/service-name": "other" } };
  const malformed = { addresses: ["192.0.2.7"], conditions: { ready: "false" } };
  for (const [label, before] of Object.entries({
    "failed command": { output: slices([]), then: "exit 1" },
    "incomplete page": { output: slices([], { continue: "synthetic-next" }) },
    "repeated slice": { output: slices([slice, slice]) },
    "foreign Service": { output: slices([{ ...slice, metadata: wrongService }]) },
    "foreign namespace": {
      output: slices([{ ...slice, metadata: { ...slice.metadata, namespace: namespaceId } }]),
    },
    "malformed condition": { output: slices([{ ...slice, endpoints: [malformed] }]) },
    "oversized reply": { output: slices([]) + " ".repeat(65536) },
    "truncated reply": { output: slices([]).slice(0, -1) },
  })) {
    test(
      `workspace Gateway samples report unknown for ${label} and count an empty slice`,
      { timeout: 5_000 },
      async (t) => {
        const gateway = await gatewayReplies(t, [
          before,
          { output: slices([{ ...slice, endpoints: null }]) },
        ]);
        const overlap = heldRead(t);
        const fixture = await workspaceFixture(t, ["saved", overlap.respond, "saved"], {
          peerReads: ["saved", "saved"],
        });
        const action = Promise.withResolvers<void>();
        const result = fixture.move(gatewayNamespace, () => action.promise);
        await overlap.started;
        action.resolve();
        await drainTurn();
        // A late 503 must not trigger a sample labelled as starting during the move.
        overlap.release("unconfirmed");
        await result;
        fixture.assertRequests();
        assert.equal((await gateway.calls()).length, 2);
        assert.deepEqual(fixture.reports.slice(4), [
          `${move} Gateway EndpointSlices trigger=baseline-confirmed state=unknown`,
          `${move} Gateway EndpointSlices trigger=after-confirmed state=listed slices=1 endpoints=0 readyNonTerminating=0 readyUnset=0 terminating=0 terminatingUnset=0`,
        ]);
      },
    );
  }

  test(
    "workspace reads bound a stalled Gateway lookup and preserve the deployment error",
    { timeout: 8_000 },
    async (t) => {
      const gateway = await gatewayReplies(t, [
        { output: slices([slice]) },
        { output: slices([]), then: 'echo $$ > "$SMOKE_SLICES/pending"; exec sleep 15' },
      ]);
      const overlap = heldRead(t);
      const peer = heldRead(t);
      const fixture = await workspaceFixture(t, ["saved", "unconfirmed", overlap.respond], {
        peerReads: ["saved", peer.respond],
      });
      const action = Promise.withResolvers<void>();
      t.signal.addEventListener("abort", () => action.resolve(), { once: true });
      const failure = new Error("synthetic deployment failure");
      const result = assert.rejects(
        fixture.move(gatewayNamespace, () => action.promise),
        (error) => error === failure,
      );
      await Promise.all([gateway.started(), overlap.started, peer.started]);
      action.reject(failure);
      await drainTurn();
      overlap.release("saved");
      peer.release("saved");
      await result;
      fixture.assertRequests();
      const pid = await gateway.pid();
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
      assert.match(
        fixture.reports.at(-1) ?? "",
        /trigger=first-unconfirmed .*completion=late state=unknown$/,
      );
      assert.equal((await gateway.calls()).length, 2);
    },
  );

  test(
    "workspace reads require the peer edit before starting the solo deployment",
    { timeout: 5_000 },
    async (t) => {
      const fixture = await workspaceFixture(t, ["saved"], { peerReads: ["mismatch"] });
      let started = false;
      await assert.rejects(
        fixture.move(noGatewayNamespace, () => {
          started = true;
        }),
        { message: `${move}: peer workspace read baseline mismatch` },
      );
      assert.equal(started, false);
      assert.deepEqual(fixture.timings, []);
      assert.match(
        workspaceReadSummaryLines(fixture.summary).join("\n"),
        /B \(A's move\) — baseline mismatch, deployment not started/,
      );
      fixture.assertRequests();
    },
  );

  test(
    "workspace reads require an exact baseline before starting deployment",
    { timeout: 5_000 },
    async (t) => {
      const fixture = await workspaceFixture(t, ["unconfirmed"]);
      let started = false;
      await assert.rejects(
        fixture.step(initial, () => {
          started = true;
        }),
        { message: "channel-proxy-initial-deploy: workspace read baseline unconfirmed" },
      );
      assert.equal(started, false);
      assert.deepEqual(fixture.timings, []);
      const summary = workspaceReadSummaryLines(fixture.summary).join("\n");
      assert.match(
        summary,
        /A \(Joint deployment\) — baseline unconfirmed, deployment not started/,
      );
      assert.match(summary, /A \(Solo move\) — not observed/);
      assert.match(summary, /B \(A's move\) — not observed/);
      fixture.assertRequests();
    },
  );

  const scenarios = [
    {
      label: "post-action reads stay unconfirmed",
      // A matching read that started during deployment cannot confirm recovery.
      overlap: "saved",
      post: ["unconfirmed", "lost-response", "unconfirmed"],
      message: "workspace read after deployment could not be confirmed",
      statuses: `${move} workspace unconfirmed HTTP status during={"unknown":0} after={"503":2,"unknown":1}`,
    },
    {
      label: "an overlapping read returns different content",
      overlap: "mismatch",
      post: ["saved"],
      message: "workspace read did not match the saved edit",
    },
    {
      label: "a post-action read returns different content",
      overlap: "saved",
      post: ["mismatch"],
      message: "workspace read did not match the saved edit",
    },
    {
      label: "an overlapping HTTP 200 contains invalid JSON before an exact read",
      overlap: "invalid-json",
      post: ["saved"],
      message: "workspace read did not match the saved edit",
    },
    {
      label: "an overlapping HTTP 200 contains a null envelope before an exact read",
      overlap: "null-envelope",
      post: ["saved"],
      message: "workspace read did not match the saved edit",
    },
  ] as const;
  for (const scenario of scenarios) {
    test(`workspace reads fail if ${scenario.label}`, { timeout: 5_000 }, async (t) => {
      const overlap = heldRead(t);
      const fixture = await workspaceFixture(t, ["saved", overlap.respond, ...scenario.post], {
        peerReads: ["saved", "saved"],
      });
      const action = Promise.withResolvers<void>();
      const outcome = assert.rejects(
        fixture.move(noGatewayNamespace, () => action.promise),
        {
          message: `${move}: ${scenario.message}`,
        },
      );
      await overlap.started;
      action.resolve();
      await drainTurn();
      overlap.release(scenario.overlap);
      await outcome;
      assert.equal(fixture.timings[0]?.status, "ok");
      fixture.assertRequests();
      assert.deepEqual(
        fixture.reports.filter((line) => line.includes("workspace unconfirmed HTTP status")),
        "statuses" in scenario ? [scenario.statuses] : [],
      );
      const summary = workspaceReadSummaryLines(fixture.summary).join("\n");
      if (scenario.post[0] === "unconfirmed") {
        assert.ok(summary.includes("| Solo move | After | 0 | 3 | 0 |"));
        assert.match(
          summary,
          /The previous match was at \d+ ms\. The first unconfirmed read finished at \d+ ms\. No later match observed/,
        );
      } else {
        const when = scenario.post[0] === "mismatch" ? "After" : "During";
        assert.ok(summary.includes(`| Solo move | ${when} | 0 | 0 | 1 |`));
        assert.match(summary, /No unconfirmed read observed/);
      }
      assert.doesNotMatch(fixture.reports.join("\n"), /synthetic|USER\.md/);
    });
  }

  const peerScenarios = [
    {
      label: "saves and reads back a new edit on B while A's deployment is in flight",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
      save: { reply: "replacement", timing: "inside-action", expected: "confirmed-inside-action" },
      post: "replacement",
    },
    {
      label: "saves and reads back on B after A recovers while A's deployment is in flight",
      reply: "saved",
      timing: "inside-action",
      recoverBeforePeerRead: true,
      expected: "confirmed-inside-action",
      save: { reply: "replacement", timing: "inside-action", expected: "confirmed-inside-action" },
      post: "replacement",
    },
    {
      label: "classifies a confirmed save as late when its readback outlasts the action",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
      save: { reply: "replacement", timing: "late", expected: "confirmed-late" },
      post: "replacement",
    },
    {
      label: "fails a stale immediate readback even when the new peer edit is visible later",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
      save: { reply: "saved", timing: "inside-action", expected: "failed" },
      post: "replacement",
      error: "peer workspace save and readback could not be confirmed",
    },
    {
      label: "rejects the old peer edit after a confirmed save",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
      save: { reply: "replacement", timing: "inside-action", expected: "confirmed-inside-action" },
      post: "saved",
      after: "mismatch",
      error: "peer workspace read after deployment mismatch",
    },
    {
      label: "fails a lost PUT response without replay even when the new edit persisted",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
      save: { reply: "lost", timing: "inside-action", expected: "failed" },
      post: "replacement",
      error: "peer workspace save and readback could not be confirmed",
    },
    {
      label: "rejects A's edit in the peer response even after A recovers",
      reply: "mismatch",
      timing: "inside-action",
      expected: "mismatch-inside-action",
      error: "peer workspace read during sample mismatch",
    },
    {
      label: "rejects an unavailable peer even after A recovers",
      reply: "unconfirmed",
      timing: "inside-action",
      expected: "unconfirmed-inside-action",
      error: "peer workspace read during sample unconfirmed",
    },
    {
      label: "classifies an exact peer response received after the action as late",
      reply: "saved",
      timing: "late",
      expected: "confirmed-late",
    },
    {
      label: "rejects a lost peer edit after the deployment",
      reply: "saved",
      timing: "late",
      expected: "confirmed-late",
      post: "mismatch",
      error: "peer workspace read after deployment mismatch",
    },
    {
      label: "drains an in-flight peer failure and preserves the original deployment failure",
      reply: "mismatch",
      timing: "late",
      expected: "mismatch-late",
      failDeployment: true,
    },
    {
      label: "drains an in-flight save failure and preserves the original deployment failure",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
      save: { reply: "saved", timing: "late", expected: "failed" },
      failDeployment: true,
    },
  ] as const;
  for (const scenario of peerScenarios) {
    test(`workspace observer ${scenario.label}`, { timeout: 5_000 }, async (t) => {
      const recovery = heldRead(t);
      const afterRecovery = "recoverBeforePeerRead" in scenario ? heldRead(t) : undefined;
      const peerProbe = heldRead(t);
      const save = "save" in scenario ? scenario.save : undefined;
      const readback = save && save.reply !== "lost" ? heldRead(t) : undefined;
      const failDeployment = "failDeployment" in scenario;
      const post = "post" in scenario ? scenario.post : "saved";
      const agentReads: PlannedRead[] = ["saved", "unconfirmed", recovery.respond];
      const peerReads: PlannedRead[] = ["saved", peerProbe.respond];
      if (afterRecovery) {
        agentReads.push(afterRecovery.respond);
      }
      if (readback) {
        peerReads.push(readback.respond);
      }
      if (!failDeployment) {
        agentReads.push("saved");
        peerReads.push(post);
      }
      const fixture = await workspaceFixture(t, agentReads, {
        peerReads,
        ...(save ? { peerPut: save.reply === "lost" ? "lose-response" : "acknowledge" } : {}),
      });
      const action = Promise.withResolvers<string>();
      t.signal.addEventListener("abort", () => action.resolve("moved-revision"), { once: true });
      const failure = new Error("synthetic deployment failure");
      let settled = false;
      const result = fixture
        .move(noGatewayNamespace, () => action.promise)
        .finally(() => {
          settled = true;
        });
      const outcome = result.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      // Keep an A read pending so its cadence cannot consume the post-action reply.
      await peerProbe.started;
      await recovery.started;
      if (afterRecovery) {
        // Once A starts the next read, it has processed recovery while B's probe is pending.
        recovery.release("saved");
        await afterRecovery.started;
      }
      assert.equal(fixture.timings.length, 0);
      if (scenario.timing === "inside-action") {
        peerProbe.release(scenario.reply);
        await fixture.peerProbeResponded;
        await readback?.started;
        if (save?.timing === "inside-action") {
          if (save.reply !== "lost") {
            readback?.release(save.reply);
          }
          await fixture.peerSaveResponded;
        }
        await drainTurn();
      }
      if (failDeployment) {
        action.reject(failure);
      } else {
        action.resolve("moved-revision");
      }
      await drainTurn();
      (afterRecovery ?? recovery).release("saved");
      if (scenario.timing === "late" || save?.timing === "late") {
        await fixture.recoveryResponded;
        await drainTurn();
        assert.equal(fixture.timings[0]?.status, failDeployment ? "failed" : "ok");
        assert.equal(settled, false);
        assert.equal(fixture.requestCount(), readback ? 7 : 5);
        if (scenario.timing === "late") {
          peerProbe.release(scenario.reply);
        }
        if (save?.timing === "late") {
          readback?.release(save.reply);
        }
      }
      const completed = await outcome;
      if (failDeployment) {
        assert.ok("error" in completed);
        assert.equal(completed.error, failure);
      } else if ("error" in scenario) {
        assert.ok("error" in completed);
        assert.ok(completed.error instanceof Error);
        assert.equal(completed.error.message, `${move}: ${scenario.error}`);
      } else {
        assert.deepEqual(completed, { value: "moved-revision" });
      }
      fixture.assertRequests();
      const peerLine = fixture.reports[1] ?? "";
      const peerTime = / peerReadCompletedMs=(\d+)$/.exec(peerLine);
      const saveTime = / peerSaveCompletedMs=(-?\d+)$/.exec(fixture.reports[2] ?? "");
      const agentTimes =
        / firstUnconfirmedReadCompletedMs=(\d+) firstConfirmedAfterUnconfirmedReadCompletedMs=(\d+)$/.exec(
          fixture.reports[0] ?? "",
        );
      assert.ok(peerTime && saveTime && agentTimes);
      const peerReadMs = Number(peerTime[1]);
      const peerSaveMs = Number(saveTime[1]);
      const recoveryMs = Number(agentTimes[2]);
      assert.ok(peerReadMs >= Number(agentTimes[1]));
      if (afterRecovery) {
        assert.ok(peerReadMs >= recoveryMs);
      }
      if (save) {
        assert.ok(peerSaveMs >= peerReadMs);
        if (!afterRecovery) {
          assert.ok(save.timing === "late" ? peerSaveMs >= recoveryMs : peerSaveMs <= recoveryMs);
        }
      } else {
        assert.equal(peerSaveMs, -1);
      }
      const defaultAfter = post === "mismatch" ? post : "confirmed";
      const after = "after" in scenario ? scenario.after : defaultAfter;
      assert.equal(
        fixture.reports[1],
        `${move} peer file check baselineConfirmed=1 during=${scenario.expected} ` +
          `after=${failDeployment ? "not-attempted" : after} peerReadCompletedMs=${peerReadMs}`,
      );
      assert.equal(
        fixture.reports[2],
        `${move} peer save check save=${save?.expected ?? "not-attempted"} peerSaveCompletedMs=${peerSaveMs}`,
      );
      // A peer failure must not increase Agent A's count.
      assert.equal(
        fixture.reports[3],
        `${move} workspace unconfirmed HTTP status during={"503":1,"unknown":0} after={"unknown":0}`,
      );
      const summary = workspaceReadSummaryLines(fixture.summary).join("\n");
      const readOutcome = scenario.reply === "saved" ? "confirmed" : scenario.reply;
      const readWhen = scenario.timing === "inside-action" ? "during move" : "after move (late)";
      let saved = "not attempted";
      if (save) {
        const saveOutcome = save.expected === "failed" ? "failed" : "confirmed";
        const saveWhen = save.timing === "inside-action" ? "during move" : "after move (late)";
        saved = `${saveOutcome} ${saveWhen} at ${peerSaveMs} ms`;
      }
      assert.ok(
        summary.includes(
          `B (A's move) — baseline confirmed. Read ${readOutcome} ${readWhen} at ${peerReadMs} ms. Save and readback ${saved}. Post-move read ${failDeployment ? "not attempted" : after}.`,
        ),
      );
      assert.doesNotMatch(summary, /synthetic|USER\.md/);
      assert.doesNotMatch(fixture.reports.join("\n"), /synthetic|USER\.md/);
    });
  }

  test(
    "workspace reads drain a pending read and preserve the original deployment failure",
    { timeout: 5_000 },
    async (t) => {
      const overlap = heldRead(t);
      const fixture = await workspaceFixture(t, ["saved", overlap.respond], {
        peerReads: ["saved"],
        onReport: () => {
          throw new Error("synthetic reporting failure");
        },
      });
      const action = Promise.withResolvers<void>();
      const failure = new Error("synthetic deployment failure");
      let settled = false;
      const result = fixture.move(noGatewayNamespace, () => action.promise);
      const outcome = assert.rejects(
        result.finally(() => {
          settled = true;
        }),
        (error) => error === failure,
      );
      await overlap.started;
      action.reject(failure);
      await drainTurn();
      assert.equal(fixture.timings[0]?.status, "failed");
      assert.equal(settled, false);
      overlap.release("unconfirmed");
      await outcome;
      // More than one cadence tick has passed, so no observer can make another request.
      await delay(10);
      fixture.assertRequests();
      assert.match(
        fixture.reports[0] ?? "",
        /duringUnconfirmed=1 .*afterConfirmed=0 afterUnconfirmed=0/,
      );
      assert.match(
        workspaceReadSummaryLines(fixture.summary).join("\n"),
        /No later match observed/,
      );
    },
  );
}
