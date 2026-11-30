import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { setImmediate as drainTurn, setTimeout as delay } from "node:timers/promises";

import {
  channelProxyDeploymentStep,
  createStepRecorder,
} from "../../scripts/ci/first-agent-smoke/process.ts";
import { createApi } from "../../scripts/ci/first-agent-smoke/setup.ts";
import { observeChannelProxyWorkspaceReads } from "../../scripts/ci/first-agent-smoke/workspace-reads.ts";
import { listen } from "../helpers/listen.ts";

const initial = "channel-proxy-initial-deploy";
const move = "channel-proxy-move-deploy";
const namespaceId = "synthetic-namespace";
const agentId = "synthetic-agent-a";
const peerId = "synthetic-agent-b";
const key = "synthetic-api-key";
const savedEdit = "synthetic saved workspace edit\n";
const peerEdit = "synthetic peer workspace edit\n";
const responseDetail = "synthetic response detail";
const agentPath = `/namespaces/${namespaceId}/agents/${agentId}/workspace/files/USER.md`;
const peerPath = `/namespaces/${namespaceId}/agents/${peerId}/workspace/files/USER.md`;

type ReadReply =
  | "saved"
  | "unconfirmed"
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
    onReport,
  }: { peerReads?: PlannedRead[]; onReport?: (line: string) => void } = {},
) {
  const requests: Array<{
    method: string | undefined;
    path: string | undefined;
    key: string | string[] | undefined;
  }> = [];
  let agentRequests = 0;
  let peerRequests = 0;
  const port = await listen(
    t,
    createServer(async (request, response) => {
      const isPeer = request.url === peerPath;
      const reply = isPeer ? peerReads[peerRequests++] : reads[agentRequests++];
      requests.push({
        method: request.method,
        path: request.url,
        key: request.headers["x-api-key"],
      });
      const outcome = typeof reply === "function" ? await reply() : reply;
      if (outcome === "saved" || outcome === "mismatch") {
        const expectedEdit = isPeer ? peerEdit : savedEdit;
        const wrongEdit = isPeer ? savedEdit : responseDetail;
        const content = outcome === "saved" ? expectedEdit : wrongEdit;
        response.end(
          JSON.stringify({
            data: { name: "USER.md", content },
          }),
        );
      } else if (outcome === "invalid-json" || outcome === "unconfirmed-invalid-json") {
        response.writeHead(outcome === "invalid-json" ? 200 : 503).end(responseDetail);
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
  let agentReplies = 0;
  let peerReplies = 0;
  const observation = observeChannelProxyWorkspaceReads(
    recorder.smokeStep,
    {
      namespaceId,
      api: async (method, path, body) => {
        try {
          return await api(method, path, body);
        } finally {
          // In the overlapping scenarios these are A's recovery and B's probe replies.
          if (path === agentPath && ++agentReplies === 3) {
            recoveryResponded.resolve();
          }
          if (path === peerPath && ++peerReplies === 2) {
            peerProbeResponded.resolve();
          }
        }
      },
    },
    { agent: { id: agentId }, savedEdit },
    { agent: { id: peerId }, savedEdit: peerEdit },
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
    requestCount: () => requests.length,
    assertRequests() {
      const expected = (path: string) => ({ method: "GET", path, key });
      assert.deepEqual(
        requests.filter(({ path }) => path !== peerPath),
        reads.map(() => expected(agentPath)),
      );
      assert.deepEqual(
        requests.filter(({ path }) => path === peerPath),
        peerReads.map(() => expected(peerPath)),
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

export function registerWorkspaceReadCases() {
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
          "unconfirmed",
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
      const solo = fixture.step(move, () => moved.promise);
      await uninterrupted.started;
      moved.resolve("moved-revision");
      await drainTurn();
      uninterrupted.release("saved");
      assert.equal(await solo, "moved-revision");
      assert.equal(await fixture.step("channel-proxy-clear-deploy", () => "clear"), "clear");
      fixture.assertComplete();
      fixture.assertRequests();
      assert.equal(fixture.reports.length, 3);
      const observed =
        /^channel-proxy-initial-deploy workspace reads baselineConfirmed=1 duringConfirmed=1 duringUnconfirmed=1 duringMismatch=0 afterConfirmed=1 afterUnconfirmed=1 afterMismatch=0 firstUnconfirmedReadCompletedMs=(\d+) firstConfirmedAfterUnconfirmedReadCompletedMs=(\d+)$/;
      const offsets = observed.exec(fixture.reports[0] ?? "");
      assert.ok(offsets);
      assert.ok(Number(offsets[2]) >= Number(offsets[1]));
      assert.equal(
        fixture.reports[1],
        "channel-proxy-move-deploy workspace reads baselineConfirmed=1 duringConfirmed=1 duringUnconfirmed=0 duringMismatch=0 afterConfirmed=1 afterUnconfirmed=0 afterMismatch=0 firstUnconfirmedReadCompletedMs=-1 firstConfirmedAfterUnconfirmedReadCompletedMs=-1",
      );
      assert.equal(
        fixture.reports[2],
        `${move} peer file check baselineConfirmed=1 during=not-attempted after=confirmed peerReadCompletedMs=-1`,
      );
    },
  );

  test(
    "workspace reads require the peer edit before starting the solo deployment",
    { timeout: 5_000 },
    async (t) => {
      const fixture = await workspaceFixture(t, ["saved"], { peerReads: ["mismatch"] });
      let started = false;
      await assert.rejects(
        fixture.step(move, () => {
          started = true;
        }),
        { message: `${move}: peer workspace read baseline mismatch` },
      );
      assert.equal(started, false);
      assert.deepEqual(fixture.timings, []);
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
      fixture.assertRequests();
    },
  );

  const scenarios = [
    {
      label: "post-action reads stay unconfirmed",
      overlap: "saved",
      post: ["unconfirmed", "unconfirmed", "unconfirmed"],
      message: "workspace read after deployment could not be confirmed",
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
        fixture.step(move, () => action.promise),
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
      assert.doesNotMatch(fixture.reports.join("\n"), /synthetic|USER\.md/);
    });
  }

  const peerScenarios = [
    {
      label: "confirms the peer while A's deployment is in flight",
      reply: "saved",
      timing: "inside-action",
      expected: "confirmed-inside-action",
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
  ] as const;
  for (const scenario of peerScenarios) {
    test(`workspace observer ${scenario.label}`, { timeout: 5_000 }, async (t) => {
      const recovery = heldRead(t);
      const peerProbe = heldRead(t);
      const failDeployment = "failDeployment" in scenario;
      const post = "post" in scenario ? scenario.post : "saved";
      const agentReads: PlannedRead[] = ["saved", "unconfirmed", recovery.respond];
      const peerReads: PlannedRead[] = ["saved", peerProbe.respond];
      if (!failDeployment) {
        agentReads.push("saved");
        peerReads.push(post);
      }
      const fixture = await workspaceFixture(t, agentReads, { peerReads });
      const action = Promise.withResolvers<string>();
      t.signal.addEventListener("abort", () => action.resolve("moved-revision"), { once: true });
      const failure = new Error("synthetic deployment failure");
      let settled = false;
      const result = fixture
        .step(move, () => action.promise)
        .finally(() => {
          settled = true;
        });
      const outcome = result.then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      // The next A read stays pending so its sampling cadence cannot consume
      // the post-action reply while the test controls the peer response.
      await peerProbe.started;
      await recovery.started;
      assert.equal(fixture.timings.length, 0);
      if (scenario.timing === "inside-action") {
        peerProbe.release(scenario.reply);
        await fixture.peerProbeResponded;
        await drainTurn();
      }
      if (failDeployment) {
        action.reject(failure);
      } else {
        action.resolve("moved-revision");
      }
      await drainTurn();
      recovery.release("saved");
      if (scenario.timing === "late") {
        await fixture.recoveryResponded;
        await drainTurn();
        assert.equal(fixture.timings[0]?.status, failDeployment ? "failed" : "ok");
        assert.equal(settled, false);
        assert.equal(fixture.requestCount(), 5);
        peerProbe.release(scenario.reply);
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
      const firstMiss = / firstUnconfirmedReadCompletedMs=(\d+)/.exec(fixture.reports[0] ?? "");
      assert.ok(peerTime && firstMiss);
      assert.ok(Number(peerTime[1]) >= Number(firstMiss[1]));
      const after = post === "saved" ? "confirmed" : post;
      assert.equal(
        fixture.reports[1],
        `${move} peer file check baselineConfirmed=1 during=${scenario.expected} ` +
          `after=${failDeployment ? "not-attempted" : after} peerReadCompletedMs=${peerTime[1]}`,
      );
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
      const result = fixture.step(move, () => action.promise);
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
    },
  );
}
