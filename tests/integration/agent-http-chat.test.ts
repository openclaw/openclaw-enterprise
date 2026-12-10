import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type { PlatformUnitOfWork } from "../../packages/occ/src/index.ts";
import { AuditCaptureObserver } from "../../packages/occ/src/audit-capture-observer.ts";
import { ProtectedChatOutput } from "../../apps/controller/src/http/protected-chat-output.ts";
import type { AuditEvent, AgentRevision } from "../../packages/contracts/src/index.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { createConsoleAppFixture, memberRole } from "../helpers/console-app.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { listen } from "../helpers/listen.ts";
import { waitUntil, within } from "../helpers/wait-for.ts";

test("HTTP capture keeps a committed Namespace policy when an older lookup finishes later", async (t) => {
  const stale = { version: "before", enabled: false };
  const pending = Promise.withResolvers<typeof stale>();
  const received: AuditEvent[] = [];
  let started = false;
  const options = {
    load: () => {
      started = true;
      return pending.promise;
    },
    startup: async () => {
      throw new Error("unexpected installation lookup");
    },
    deliver: (event: AuditEvent) => {
      received.push(event);
    },
    loss: () => {},
    failure: () => {},
  };
  const observer = new AuditCaptureObserver(options);
  t.after(() => observer.close());
  const namespaceId = `ns_${randomUUID()}`;
  const request: AuditEvent = {
    id: `aud_${randomUUID()}`,
    namespaceId,
    installationId: `ins_${randomUUID()}`,
    resource: { kind: "agent", id: `agt_${randomUUID()}`, namespaceId },
    kind: "runtime_activity",
    action: "agent.message.received",
    outcome: "success",
    actorId: "unresolved",
    occurredAt: new Date().toISOString(),
  };
  const secret = randomUUID();
  const observe = () =>
    observer.observe(request, [{ kind: "message_input", value: "short test prompt" }], secret);
  observe();
  assert.ok(started, "the older lookup must be pending");
  observer.rememberNamespace(namespaceId, {
    version: "after",
    enabled: true,
    maxItemBytes: 1024,
    capacityBytes: 8192,
    contentRetentionDays: 1,
  });
  // An outstanding response may still arrive even after the lookup is cancelled.
  pending.resolve(stale);
  await setImmediate();
  observe();
  const item = received.at(-1)?.content?.[0];
  assert.equal(item?.capturePolicyVersion, "after");
  assert.equal(item?.status, "captured");
});

test("HTTP capture does not present a text choice alone as a complete mixed-choice stream", () => {
  const capture = new ProtectedChatOutput(4096);
  const choices = [
    { index: 0, delta: { content: "first answer" } },
    { index: 1, delta: { tool_calls: [{ index: 0, function: { name: "lookup" } }] } },
  ];
  capture.push(Buffer.from(`data: ${JSON.stringify({ choices })}\n\ndata: [DONE]\n\n`));
  const result = capture.finish(true);
  assert.ok(
    !result.available || ("partial" in result && result.partial === true),
    "a choice without observable text must be marked partial or unavailable",
  );
});

test("recent Namespaces outside a 1024-override prefix remain warm across sparse traffic", async (t) => {
  const installation = {
    version: "install",
    policy: {
      enabled: true,
      allowNamespaceOverride: true,
      allowAuditDeletion: false,
      contentRetentionDays: 1,
      maxItemBytes: 1024,
      capacityBytes: 8192,
    } as const,
  };
  const inherited = {
    version: "install",
    enabled: true,
    contentRetentionDays: 1,
    maxItemBytes: 1024,
    capacityBytes: 8192,
  };
  const outside = { ...inherited, version: "install.override-1025" };
  const prefix = Array.from({ length: 1024 }, (_, i) => ({
    id: `prefix-${i}`,
    policy: { ...inherited, version: `install.override-${i}` },
  }));
  const seen: AuditEvent[] = [];
  const recentRequests: string[][] = [];
  const observer = new AuditCaptureObserver({
    load: async (_i: string, id: string) => (id === "outside" ? outside : inherited),
    startup: async (_i: string, _signal: AbortSignal, ids: readonly string[]) => {
      recentRequests.push([...ids]);
      return {
        installation,
        namespaces: prefix,
        completeOverrides: false,
        recentNamespaces: ids.map((id) => ({ id, policy: id === "outside" ? outside : inherited })),
      };
    },
    deliver: (event: AuditEvent) => seen.push(event),
    loss: () => {},
    failure: () => {},
  });
  t.after(() => observer.close());
  await observer.start("ins_test");
  const observe = (id: string) =>
    observer.observe(
      {
        id: `aud_${randomUUID()}`,
        actorId: "unresolved",
        installationId: "ins_test",
        namespaceId: id,
        occurredAt: new Date().toISOString(),
        kind: "runtime_activity",
        action: "agent.message.received",
        resource: { kind: "agent", id: "agt_test", namespaceId: id },
        outcome: "success",
      },
      [{ kind: "message_input", value: "hello" }],
      "s".repeat(32),
    );
  observe("outside");
  observe("inheriting");
  await setImmediate();
  observe("outside");
  observe("inheriting");
  assert.deepEqual(
    seen.slice(-2).map((e) => e.content?.[0]?.status),
    ["captured", "captured"],
  );
  await waitUntil(
    "periodic refresh includes recent Namespaces",
    () => recentRequests.some((ids) => ids.includes("outside") && ids.includes("inheriting")),
    { timeoutMs: 2500 },
  );
  await new Promise((resolve) => setTimeout(resolve, 3100));
  observe("outside");
  observe("inheriting");
  assert.deepEqual(
    seen.slice(-2).map((e) => e.content?.[0]?.status),
    ["captured", "captured"],
  );
});

// Real Fastify, authentication and native IAM admission. No runtime completion is simulated.
test("HTTP chat authenticates and authorizes the exact Agent before reporting unavailable revisions", async (t) => {
  const f = await createConsoleAppFixture(t);
  await f.bootstrap();
  const namespace = await f.createNamespace("HTTP chat admission");
  const agent = await f.createAgent(namespace.id, "HTTP chat Agent");
  const path = `/agents/${agent.id}/chat`;
  const body = { messages: [{ role: "user", content: "Hello" }] };
  const request = (session: Awaited<ReturnType<typeof f.signIn>> | null, url = path) =>
    f.request("POST", url, { session, body });
  assert.equal((await request(null)).status, 401);
  const reader = await f.createNamespaceMember("http-reader", namespace.id, [["read", "agent"]]);
  assert.equal((await request(await f.signIn(reader.credentials))).status, 403);
  const hidden = await f.createNamespaceMember("http-hidden", namespace.id, [
    ["read", "namespace"],
  ]);
  assert.equal((await request(await f.signIn(hidden.credentials))).status, 404);
  assert.equal((await f.request("POST", `/agents/agt_${randomUUID()}/chat`, { body })).status, 404);
  // A Kubernetes Agent without a running revision is unavailable; admission still ran first.
  assert.equal((await f.request("POST", path, { body })).status, 503);
  for (const invalid of [
    { ...body, model: "openclaw:another-agent" },
    { ...body, user: "é".repeat(65) },
    { ...body, stream: "true" },
  ]) {
    assert.equal((await f.request("POST", path, { body: invalid })).status, 400);
  }
  assert.equal((await f.request("POST", `${path}?agent=other`, { body })).status, 400);
  assert.equal(
    (await f.request("POST", path, { body, headers: { "x-openclaw-scopes": "operator.admin" } }))
      .status,
    400,
  );
});

test("Docker Compute reports absent HTTP capability before the Agent is deployed", async (t) => {
  const { DockerComputeDriver } =
    await import("../../apps/controller/src/drivers/compute/docker/index.ts");
  const f = await createConsoleAppFixture(t, {
    computeDriver: new DockerComputeDriver({
      images: { gateway: "runtime:unused", agent: "runtime:unused" },
    }),
  });
  await f.bootstrap();
  const namespace = await f.createNamespace("Unsupported HTTP chat");
  const agent = await f.createAgent(namespace.id, "Undeployed Docker Agent");
  assert.equal(
    (
      await f.request("POST", `/agents/${agent.id}/chat`, {
        body: { messages: [{ role: "user", content: "Do not execute." }] },
      })
    ).status,
    501,
  );
});

test("SSH Compute reports absent HTTP capability for an undeployed embedded Agent", async (t) => {
  const { SshComputeDriver } =
    await import("../../apps/controller/src/drivers/compute/ssh/index.ts");
  const f = await createConsoleAppFixture(t, {
    computeDriver: new SshComputeDriver({
      ssh: { identityFile: "/unused/identity", knownHostsFile: "/unused/known-hosts" },
      hosts: { local: { address: "127.0.0.1", user: "root" } },
      runtime: {
        nodePath: "/usr/bin/node",
        openclawPath: "/opt/openclaw/openclaw.mjs",
        user: "operator",
        root: "/var/lib/openclaw",
      },
      network: { gatewayPortRange: { start: 18800, end: 18899 } },
    }),
  });
  await f.bootstrap();
  const namespace = await f.createNamespace("Unsupported SSH HTTP chat");
  const agent = await f.createAgent(
    namespace.id,
    "Undeployed SSH Agent",
    createHarnessConfiguration("openclaw", "gpt-6-astra"),
    { executionMode: "embedded" },
  );
  assert.equal(
    (
      await f.request("POST", `/agents/${agent.id}/chat`, {
        body: { messages: [{ role: "user", content: "Do not execute." }] },
      })
    ).status,
    501,
  );
});

test("HTTP chat conceals and audits an Agent outside a service key's Namespace", async (t) => {
  // Load API-created IAM identities when issuing the real Namespace-scoped key.
  const f = await createConsoleAppFixture(t, { provisionedPeople: [] });
  await f.bootstrap();
  const home = await f.createNamespace("HTTP key home");
  const other = await f.createNamespace("HTTP key outside");
  const agent = await f.createAgent(other.id, "Outside Agent");
  const principal = await f.request("POST", `/namespaces/${home.id}/iam/service-principals`, {
    body: {},
  });
  assert.equal(principal.status, 201);
  const issued = await f.request("POST", "/api/auth/service-keys", {
    body: { servicePrincipalId: principal.data.id, namespaceId: home.id, name: "http-scope" },
  });
  assert.equal(issued.status, 201, JSON.stringify(issued.body.error));
  const before = f.auditSink.events.length;
  const result = await f.request("POST", `/agents/${agent.id}/chat`, {
    session: null,
    headers: { "x-api-key": issued.data.key },
    body: { messages: [{ role: "user", content: "Must not execute." }] },
  });
  assert.equal(result.status, 404);
  const denial = f.auditSink.events
    .slice(before)
    .find((event) => event.kind === "authorization_denial");
  assert.ok(denial, "credential-scope denials must retain attributable audit evidence");
  assert.deepEqual(denial.resource, { kind: "agent", id: agent.id, namespaceId: other.id });
  assert.equal(denial.namespaceId, other.id);
  assert.deepEqual(denial.authorization, {
    principalId: principal.data.id,
    action: "operate",
    resource: { kind: "agent", id: agent.id, namespaceId: other.id },
  });
  assert.ok(!JSON.stringify(denial).includes(issued.data.key));
});

async function streamingChatFixture(
  t: TestContext,
  streamBody: () => string | Promise<string>,
  auditSink?: InMemoryAuditSink,
) {
  const f = await createConsoleAppFixture(t, auditSink === undefined ? {} : { auditSink });
  await f.bootstrap();
  const namespace = await f.createNamespace("HTTP chat streaming", { ready: true });
  const agent = await f.createAgent(
    namespace.id,
    "HTTP chat streaming",
    createHarnessConfiguration("openclaw", "gpt-4.1"),
    { executionMode: "embedded" },
  );
  const { revision } = await f.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await f.createNamespaceMember("chat-member", namespace.id, [
    ["read", "agent"],
    ["operate", "agent"],
  ]);
  const session = await f.signIn(member.credentials);
  const path = `/agents/${agent.id}/chat`;
  const port = await listen(
    t,
    createServer(async (request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(await streamBody());
    }),
  );
  // Keep the real revision selection and authorization. Redirect only the Gateway transport.
  const compute = f.controller.selectedDriver("compute");
  assert.ok(compute instanceof KubernetesComputeDriver);
  const select = compute.getChatCompletionsEndpoint.bind(compute);
  t.mock.method(compute, "getChatCompletionsEndpoint", (active: AgentRevision) => {
    const selected = select(active);
    if (selected.status !== "available") {
      return selected;
    }
    const url = new URL(selected.url);
    url.protocol = "http:";
    url.host = `127.0.0.1:${port}`;
    return { ...selected, url: url.href };
  });

  const makeRequest = (signal?: AbortSignal) =>
    new Request(new URL(path, f.origin), {
      method: "POST",
      headers: authenticatedHeaders(session, { "content-type": "application/json" }),
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], stream: true }),
      signal: signal ?? null,
    });
  const post = () => f.fetch(makeRequest());
  return { f, agent, revision, makeRequest, post };
}

test("an audit outage permits authorized HTTP chat and still denies a signed-in reader", async (t) => {
  class FailingSink extends InMemoryAuditSink {
    failed = false;
    override async append(event: Parameters<InMemoryAuditSink["append"]>[0]) {
      if (this.failed) {
        throw new Error("writer unavailable");
      }
      return super.append(event);
    }
  }
  const sink = new FailingSink();
  let gatewayCalls = 0;
  const { f, agent, post } = await streamingChatFixture(
    t,
    () => {
      gatewayCalls += 1;
      return 'data: {"id":"completion-1"}\n\ndata: [DONE]\n\n';
    },
    sink,
  );
  const reader = await f.createNamespaceMember("chat-outage-reader", agent.namespaceId, [
    ["read", "agent"],
  ]);
  const signedInReader = await f.signIn(reader.credentials);
  sink.failed = true;
  const permitted = await post();
  assert.equal(permitted.status, 200);
  await permitted.text();
  const denied = await f.request("POST", `/agents/${agent.id}/chat`, {
    session: signedInReader,
    body: { messages: [{ role: "user", content: "Must not forward" }] },
  });
  assert.equal(denied.status, 403);
  assert.equal(gatewayCalls, 1);
});

test("HTTP chat records the reason for interruption during the final permission check", async (t) => {
  let forwarded = false;
  const { f, agent, revision, makeRequest } = await streamingChatFixture(t, () => {
    forwarded = true;
    return 'data: {"id":"completion-1"}\n\ndata: [DONE]\n\n';
  });

  for (const scenario of [
    "identity timeout",
    "authorization timeout",
    "disconnect",
    "revocation",
  ] as const) {
    await t.test(scenario, async (t) => {
      forwarded = false;
      const start = f.auditSink.events.length;
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      t.after(() => resume.resolve());
      const iam = f.iamDriver;
      // Block only the check after forwarding. Admission must complete normally.
      if (scenario === "identity timeout" || scenario === "disconnect") {
        const lookup = iam.lookupIdentity.bind(iam);
        const hold: typeof iam.lookupIdentity = async (input) => {
          if (forwarded) {
            reached.resolve();
            await resume.promise;
            return lookup(input).finally(settled.resolve);
          }
          return lookup(input);
        };
        t.mock.method(iam, "lookupIdentity", hold);
      } else {
        const authorize = iam.authorize.bind(iam);
        const hold: typeof iam.authorize = async (input) => {
          if (forwarded && input.action === "operate" && input.resource.id === agent.id) {
            reached.resolve();
            await resume.promise;
            return authorize(input).finally(settled.resolve);
          }
          return authorize(input);
        };
        t.mock.method(iam, "authorize", hold);
      }

      const client = new AbortController();
      const request = makeRequest(client.signal);
      // Node weakly references the Request's abort controller. Keep the Request
      // alive through both the explicit disconnect and cleanup.
      const abort = () => {
        client.abort();
        assert.equal(request.signal.aborted, true);
      };
      t.after(abort);
      const result = f.fetch(request);
      const interrupted = assert.rejects(result, {
        code: scenario === "disconnect" ? "ABORT_ERR" : "ECONNRESET",
      });
      await within(
        Promise.race([
          reached.promise,
          interrupted.then(() => assert.fail("The relay closed before the final IAM check.")),
        ]),
        "waiting for the final IAM check",
      );
      if (scenario === "disconnect") {
        abort();
      } else if (scenario === "revocation") {
        // Native IAM must see the revoked grant before it answers.
        const role = memberRole(f, "chat-member");
        const index = role.permissions.findIndex(({ action }) => action === "operate");
        assert.notEqual(index, -1);
        const [removed] = role.permissions.splice(index, 1);
        t.after(() => {
          if (removed !== undefined) {
            role.permissions.splice(index, 0, removed);
          }
        });
        resume.resolve();
      }
      await within(interrupted, "waiting for the relay to close the stream", 9000);
      const events = () =>
        f.auditSink.events
          .slice(start)
          .filter((event) => event.action.startsWith("openclaw.agents.chat."));
      await waitUntil("chat interruption record", () => events().length >= 2);
      // A late IAM answer must not replace the terminal outcome or create another one.
      resume.resolve();
      await within(settled.promise, "waiting for the late IAM answer");
      await setImmediate();
      const recorded = events();
      assert.deepEqual(
        recorded.map((event) => event.action),
        ["openclaw.agents.chat.admitted", "openclaw.agents.chat.interrupted"],
      );
      assert.equal(recorded[0]?.reasonCode, undefined);
      const terminal = recorded[1]!;
      assert.equal(terminal.requestId, recorded[0]?.requestId);
      assert.equal(terminal.details?.revisionId, revision.id);
      assert.equal(terminal.outcome, "failure");
      assert.equal(
        terminal.reasonCode,
        scenario.endsWith("timeout") ? "PERMISSION_CHECK_UNAVAILABLE" : undefined,
      );
    });
  }
});

test("HTTP chat interrupts a retiring Gateway before its replacement becomes active", async (t) => {
  const forwarded = Promise.withResolvers<void>();
  const shutdown = Promise.withResolvers<string>();
  t.after(() => shutdown.resolve(""));
  const completed =
    'data: {"id":"completion-2","choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n';
  let servingReplacement = false;
  const { f, agent, revision, post } = await streamingChatFixture(t, () => {
    if (servingReplacement) {
      return completed;
    }
    forwarded.resolve();
    return shutdown.promise;
  });
  const candidate = await f.deployAgent(agent.namespaceId, agent.id);
  const record = (phase: "pre-stop" | "stopping") =>
    f.controller.transact((state: PlatformUnitOfWork) =>
      state.agents.recordPredecessorReplacement(agent.namespaceId, agent.id, {
        predecessorRevisionId: revision.id,
        candidateRevisionId: candidate.id,
        phase,
      }),
    );
  await record("pre-stop");
  const response = post().then((result) => result.text());
  await within(forwarded.promise, "waiting for the chat request at the Gateway");
  await record("stopping");
  shutdown.resolve('data: {"error":{"message":"Gateway is shutting down."}}\n\ndata: [DONE]\n\n');
  await assert.rejects(response, { code: "ECONNRESET" });
  assert.equal((await post()).status, 503);
  await f.activateRevision(agent.namespaceId, agent.id, candidate.id, revision.id);
  servingReplacement = true;
  const resumed = await post();
  assert.equal(resumed.status, 200);
  assert.equal(await resumed.text(), completed);
});

test("HTTP chat streaming distinguishes SSE error frames from truncated streams", async (t) => {
  let streamBody = "";
  const { f, revision, post } = await streamingChatFixture(t, () => streamBody);

  // An SSE error frame ending with [DONE] completes the HTTP stream as a recorded chat failure.
  const errorStart = f.auditSink.events.length;
  streamBody = 'data: {"error":{"message":"upstream failure"}}\n\ndata: [DONE]\n\n';
  const failedResponse = await post();
  assert.equal(failedResponse.status, 200);
  assert.equal(await failedResponse.text(), streamBody);
  const failedEvents = f.auditSink.events
    .slice(errorStart)
    .filter((event) => event.action.startsWith("openclaw.agents.chat."));
  assert.deepEqual(
    failedEvents.map((event) => [event.action, event.outcome, event.details?.revisionId]),
    [
      ["openclaw.agents.chat.admitted", "success", revision.id],
      ["openclaw.agents.chat.failed", "failure", revision.id],
    ],
  );

  // A truncated SSE stream missing [DONE] destroys the downstream response and records interrupted.
  const truncatedStart = f.auditSink.events.length;
  streamBody = 'data: {"id":"completion-trunc","choices":[{"delta":{"content":"hi"}}]}\n\n';
  await assert.rejects(
    post().then((response) => response.text()),
    { code: "ECONNRESET" },
  );
  const truncatedEvents = () =>
    f.auditSink.events
      .slice(truncatedStart)
      .filter((event) => event.action.startsWith("openclaw.agents.chat."));
  await waitUntil("truncated SSE interruption record", () => truncatedEvents().length >= 2);
  assert.deepEqual(
    truncatedEvents().map((event) => [event.action, event.outcome, event.details?.revisionId]),
    [
      ["openclaw.agents.chat.admitted", "success", revision.id],
      ["openclaw.agents.chat.interrupted", "failure", revision.id],
    ],
  );
});
