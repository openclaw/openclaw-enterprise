import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { TLSSocket } from "node:tls";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { ProtectedChatOutput } from "../../apps/controller/src/http/protected-chat-output.ts";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import type { AgentRevision, AuditEvent } from "../../packages/contracts/src/index.ts";
import { AuditCaptureObserver } from "../../packages/occ/src/audit-capture-observer.ts";
import type { PlatformUnitOfWork } from "../../packages/occ/src/index.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { selfSigned } from "../helpers/certificates.ts";
import {
  createConsoleAppFixture,
  denialsDuring,
  grantMember,
  memberRole,
} from "../helpers/console-app.mjs";
import { restrict } from "../helpers/iam-grants.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil, within } from "../helpers/wait-for.ts";
import { captureLogs } from "./common-logging-output.ts";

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

// Contract limits specified independently of implementation constants.
const CONTRACT_RETAINED_TERMINAL_BYTES = 128;
const CONTRACT_NON_STREAM_BUFFER_LIMIT_BYTES = 256 * 1024;

// Real Fastify, authentication, native IAM admission, and loopback HTTP chat relay tests.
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
  // HTTP always requires interact, including for people who administer the native browser.
  for (const permission of ["operate", "administer"] as const) {
    const label = `http-${permission}`;
    const member = await f.createNamespaceMember(label, namespace.id, [
      ["read", "agent"],
      [permission, "agent"],
    ]);
    const session = await f.signIn(member.credentials);
    assert.equal((await request(session)).status, 403);
    grantMember(f, label, [["interact", "agent"]]);
    // The Agent has no active revision. Only an authorized caller sees the outage.
    assert.equal((await request(session)).status, 503);
  }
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
  // A matching deny wins even for the bootstrap administrator with all three grants.
  restrict(f.policy, "interact", "agent", { namespaceId: namespace.id, resourceId: agent.id });
  const restricted = await denialsDuring(f.auditSink, () => f.request("POST", path, { body }));
  assert.equal(restricted.response.status, 403);
  assert.deepEqual(restricted.denials, [{ action: "interact", kind: "agent", id: agent.id }]);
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
  const send = () =>
    f.request("POST", `/agents/${agent.id}/chat`, {
      session: null,
      headers: { "x-api-key": issued.data.key },
      body: { messages: [{ role: "user", content: "Must not execute." }] },
    });
  const result = await send();
  assert.equal(result.status, 404);
  const denial = f.auditSink.events
    .slice(before)
    .find((event) => event.kind === "authorization_denial");
  assert.ok(denial, "credential-scope denials must retain attributable audit evidence");
  assert.deepEqual(denial.resource, { kind: "agent", id: agent.id, namespaceId: other.id });
  assert.equal(denial.namespaceId, other.id);
  assert.deepEqual(denial.authorization, {
    principalId: principal.data.id,
    action: "interact",
    resource: { kind: "agent", id: agent.id, namespaceId: other.id },
  });
  assert.ok(!JSON.stringify(denial).includes(issued.data.key));
  // An outage in another Namespace must not reveal an Agent outside this key's scope.
  const outage = await f.withIamOutage(({ action }) => action === "interact", send);
  assert.equal(outage.status, 404);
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
    ["interact", "agent"],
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
  return { f, agent, revision, principalId: member.principal.id, makeRequest, post };
}

test("HTTP chat fails closed on an IAM outage and preserves access rules on an audit outage", async (t) => {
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
  // An interact-only caller lacks read. An outage must not look like a hidden Agent.
  const unavailable = await denialsDuring(sink, () =>
    f.withIamOutage(({ action }) => action === "interact", post),
  );
  assert.equal(unavailable.response.status, 503);
  await unavailable.response.text();
  assert.deepEqual(unavailable.denials, []);
  assert.equal(gatewayCalls, 0);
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
  const { f, agent, revision, principalId, makeRequest } = await streamingChatFixture(t, () => {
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
          if (forwarded && input.action === "interact" && input.resource.id === agent.id) {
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
        // Even a new operate grant cannot keep an existing chat alive after interact is revoked.
        const role = memberRole(f, "chat-member");
        const index = role.permissions.findIndex(({ action }) => action === "interact");
        assert.notEqual(index, -1);
        const [removed] = role.permissions.splice(index, 1, {
          action: "operate",
          resourceKind: "agent",
        });
        t.after(() => {
          if (removed !== undefined) {
            role.permissions.splice(index, 1, removed);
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
      for (const event of recorded) {
        assert.equal(event.actorId, principalId);
        assert.deepEqual(event.authorization, {
          principalId,
          action: "interact",
          resource: { kind: "agent", id: agent.id, namespaceId: agent.namespaceId },
        });
      }
      const terminal = recorded[1]!;
      if (scenario === "revocation") {
        assert.equal(terminal.details?.interruptionReason, "recheck_failed");
      }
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

class GateableAuditSink extends InMemoryAuditSink {
  gateAction: string | undefined;
  private gatePromise: Promise<void> | undefined;
  private releaseGate: (() => void) | undefined;
  private reachedResolve: (() => void) | undefined;
  reached: Promise<void> = Promise.resolve();

  arm(action: string): void {
    this.gateAction = action;
    this.gatePromise = new Promise<void>((resolve) => {
      this.releaseGate = resolve;
    });
    this.reached = new Promise<void>((resolve) => {
      this.reachedResolve = resolve;
    });
  }

  release(): void {
    this.gateAction = undefined;
    this.releaseGate?.();
    this.releaseGate = undefined;
    this.gatePromise = undefined;
  }

  override async append(event: AuditEvent): Promise<void> {
    if (this.gateAction !== undefined && event.action === this.gateAction) {
      this.reachedResolve?.();
      await this.gatePromise;
    }
    await super.append(event);
  }
}

function optionalMetricValue(
  exposition: string,
  name: string,
  labels: Record<string, string>,
): number | undefined {
  const expected = Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .sort();
  for (const line of exposition.split("\n")) {
    const match = /^([^ {]+)(?:\{([^}]*)\})? (\S+)$/.exec(line);
    if (match?.[1] !== name) {
      continue;
    }
    const actual = match[2]?.split(",").sort() ?? [];
    if (
      actual.length === expected.length &&
      actual.every((entry, index) => entry === expected[index])
    ) {
      return Number(match[3]);
    }
  }
  return undefined;
}

function metricValue(exposition: string, name: string, labels: Record<string, string>): number {
  const found = optionalMetricValue(exposition, name, labels);
  assert.notEqual(
    found,
    undefined,
    `expected metric ${name} with labels ${JSON.stringify(labels)} to be present`,
  );
  return found!;
}

async function withTimeout<T>(label: string, work: Promise<T>, timeoutMs = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

interface RawChatResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
  reset: boolean;
}

function startRawChat(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  options: {
    readonly abortAfterFirstChunk?: boolean;
    readonly onData?: (chunk: Buffer) => void;
  } = {},
): { readonly response: Promise<RawChatResponse>; readonly abort: () => void } {
  const payload = JSON.stringify(body);
  let settled = false;
  let resolveResponse!: (value: RawChatResponse) => void;
  const response = new Promise<RawChatResponse>((resolve) => {
    resolveResponse = resolve;
  });
  const finish = (value: RawChatResponse) => {
    if (settled) {
      return;
    }
    settled = true;
    resolveResponse(value);
  };
  const req = httpRequest(
    {
      host: "127.0.0.1",
      port,
      method: "POST",
      path,
      headers: {
        ...headers,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      },
    },
    (res) => {
      const chunks: Buffer[] = [];
      const done = (reset: boolean) =>
        finish({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          reset,
        });
      res.on("data", (chunk: Buffer) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        options.onData?.(chunk);
        if (options.abortAfterFirstChunk) {
          req.destroy();
        }
      });
      res.on("end", () => done(false));
      res.on("aborted", () => done(true));
      res.on("close", () => {
        if (!res.complete) {
          done(true);
        }
      });
      res.on("error", () => done(true));
    },
  );
  req.on("error", () => {
    finish({ status: 0, headers: {}, body: Buffer.alloc(0), reset: true });
  });
  req.end(payload);
  return {
    response,
    abort: () => {
      req.destroy();
    },
  };
}

function sendRawChat(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  options: {
    readonly abortAfterFirstChunk?: boolean;
  } = {},
): Promise<RawChatResponse> {
  return startRawChat(port, path, headers, body, options).response;
}

async function createChatRelayFixture(
  t: TestContext,
  handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> },
) {
  const upstream = createServer((req, res) => {
    void handlerRef.current(req, res);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamPort = (upstream.address() as AddressInfo).port;
  t.after(
    () =>
      new Promise<void>((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      }),
  );
  return createChatRelayApp(t, "http:", upstreamPort);
}

type ChatProtocol = "http:" | "https:";

async function createChatRelayApp(
  t: TestContext,
  protocol: ChatProtocol,
  upstreamPort: number,
  ingressTLS?: { key: Buffer; cert: Buffer },
) {
  const metrics = createOccMetrics("api");
  const { logger, lines } = captureLogs("occ-api", "info");
  const auditSink = new GateableAuditSink();
  const f = await createConsoleAppFixture(t, {
    metrics,
    logger,
    auditSink,
    ...(ingressTLS === undefined ? {} : { ingressTLS }),
  });
  await f.bootstrap();
  const computeDriver = f.controller.selectedDriver("compute");
  assert.ok(computeDriver instanceof KubernetesComputeDriver);
  const baseEndpoint = computeDriver.getChatCompletionsEndpoint.bind(computeDriver);
  t.mock.method(computeDriver, "getChatCompletionsEndpoint", (revision: AgentRevision) => {
    const selected = baseEndpoint(revision);
    if (selected.status !== "available") {
      return selected;
    }
    const url = new URL(selected.url);
    url.protocol = protocol;
    url.host = `127.0.0.1:${upstreamPort}`;
    return { ...selected, url: url.href };
  });
  const namespace = await f.createNamespace("HTTP chat relay", { ready: true });
  const agent = await f.createAgent(
    namespace.id,
    "Relay Agent",
    createHarnessConfiguration("openclaw", "gpt-6-astra"),
  );
  const revision = await f.deployAgent(namespace.id, agent.id);
  await f.activateRevision(namespace.id, agent.id, revision.id);
  const appPort = (f.app.addresses()[0] as AddressInfo).port;
  const session = await f.signIn(f.credentials);
  const publicHost = new URL(f.origin).host;
  const withHost = (sessionHeaders: Record<string, string | undefined>): Record<string, string> => {
    const out: Record<string, string> = { host: publicHost };
    for (const [key, value] of Object.entries(sessionHeaders)) {
      if (value !== undefined) {
        out[key] = value;
      }
    }
    return out;
  };
  const headers = withHost(authenticatedHeaders(session));
  t.after(() => auditSink.release());
  return {
    f,
    namespace,
    agent,
    revision,
    metrics,
    lines,
    auditSink,
    appPort,
    path: `/agents/${agent.id}/chat`,
    headers,
    withHost,
  };
}

// Use a real test-runner watchdog. Only one-shot timers for the pending chat are
// advanced; the wall clock, admission recheck interval and socket I/O stay real.
const deadlineTest = { timeout: 10_000 };
const revisionLookupMs = 2_000;

type ChatRelay = Awaited<ReturnType<typeof createChatRelayApp>>;

function startTimedChat(t: TestContext, relay: ChatRelay, onSseData?: (chunk: Buffer) => void) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The first real revision lookup consumes the total budget, not the connection
  // budget. Advance while it is pending; leave the final admission check alone.
  const { controller } = relay.f;
  const resolve = controller.resolveAgentChat.bind(controller);
  t.mock.method(
    controller,
    "resolveAgentChat",
    (...args: Parameters<typeof resolve>) => {
      const pending = resolve(...args);
      t.mock.timers.tick(revisionLookupMs);
      return pending;
    },
    { times: 1 },
  );
  const chat = startRawChat(
    relay.appPort,
    relay.path,
    relay.headers,
    { messages: [{ role: "user", content: "Hello" }], stream: onSseData !== undefined },
    onSseData ? { onData: onSseData } : {},
  );
  t.after(chat.abort);
  return chat.response;
}

async function observeRetryWindow(t: TestContext) {
  // Resetting the clock immediately would discard a queued retry. Keep the peer
  // listening for another simulated minute, yielding to real I/O between ticks.
  for (let second = 0; second < 60; second++) {
    t.mock.timers.tick(1_000);
    await setImmediate();
  }
  t.mock.timers.reset();
}

async function expectChatDeadline(
  t: TestContext,
  { lines, metrics, auditSink }: ChatRelay,
  response: Promise<RawChatResponse>,
  upstreamClosed: Promise<void>,
  streamPrefix?: Buffer,
) {
  const interruptions = () => lines.filter((line) => line.event === "http.chat_interrupted");
  // Let any premature abort reach the relay's error handler before the last millisecond.
  await setImmediate();
  assert.equal(interruptions().length, 0, "chat was interrupted before its deadline");
  t.mock.timers.tick(1);
  const [reply] = await Promise.all([response, upstreamClosed]);
  await observeRetryWindow(t);

  const requestId = reply.headers["x-request-id"];
  assert.ok(requestId);
  if (streamPrefix === undefined) {
    assert.equal(reply.status, 504);
    assert.equal(reply.reset, false);
    assert.partialDeepStrictEqual(JSON.parse(reply.body.toString()), {
      error: { code: "GATEWAY_TIMEOUT" },
      meta: { requestId },
    });
  } else {
    // Committed SSE cannot be replaced by an OCC error or release a success terminator.
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["content-type"], "text/event-stream");
    assert.equal(reply.reset, true);
    assert.deepEqual(reply.body, streamPrefix);
  }

  const stage = streamPrefix === undefined ? "pre_headers" : "post_headers";
  assert.deepEqual(
    interruptions().map((line) => [line.requestId, line.reason, line.stage, line.status]),
    [[requestId, "deadline", stage, reply.status]],
  );
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "deadline",
      stage,
      service: "api",
    }),
    1,
  );
  // A timeout does not establish whether the Gateway executed the turn.
  const events = () => auditSink.events.filter((e) => e.action.startsWith("openclaw.agents.chat."));
  await waitUntil("terminal chat audit", () => events().length >= 2);
  assert.deepEqual(
    events().map((e) => [e.requestId, e.action]),
    [
      [requestId, "openclaw.agents.chat.admitted"],
      [requestId, "openclaw.agents.chat.interrupted"],
    ],
  );
  assert.partialDeepStrictEqual(events()[1]?.details, {
    interruptionReason: "deadline",
    executionOutcome: "uncertain",
  });
}

test(
  "HTTP chat returns 504 at the 10-second connection deadline during TLS negotiation",
  deadlineTest,
  async (t) => {
    const handshake = Promise.withResolvers<number>();
    const closed = Promise.withResolvers<void>();
    let connections = 0;
    // Accept TCP and read the TLS ClientHello, but never send a ServerHello.
    const port = await listen(
      t,
      createTcpServer((socket) => {
        connections++;
        socket.once("data", (chunk: Buffer) => handshake.resolve(chunk.readUInt8()));
        socket.once("close", () => closed.resolve());
      }),
    );
    const relay = await createChatRelayApp(t, "https:", port);
    const response = startTimedChat(t, relay);
    assert.equal(await handshake.promise, 0x16, "expected a TLS handshake record");
    t.mock.timers.tick(10_000 - 1);
    await expectChatDeadline(t, relay, response, closed.promise);
    assert.equal(connections, 1, "the relay must not reconnect");
  },
);

async function createHttpsChatRelay(
  t: TestContext,
  receive: (req: IncomingMessage, res: ServerResponse) => void,
) {
  // Share one disposable leaf with the console ingress so its fixture owns both
  // trust and restoration. A second CA snapshot could outlive the subtest.
  const { key, cert } = await selfSigned(await temporaryDirectory(t, "agent-chat-https-"), {
    subjectAltName: "DNS:console.oce.localhost,IP:127.0.0.1",
  });
  const tls = { key: Buffer.from(key), cert: Buffer.from(cert) };
  const port = await listen(t, createHttpsServer(tls, receive));
  return createChatRelayApp(t, "https:", port, tls);
}

async function connectedChat(
  t: TestContext,
  onSseData?: (chunk: Buffer) => void,
  protocol: ChatProtocol = "http:",
) {
  const accepted = Promise.withResolvers<ServerResponse>();
  const closed = Promise.withResolvers<void>();
  let requests = 0;
  const receive = (req: IncomingMessage, res: ServerResponse) => {
    requests++;
    req.socket.once("close", () => closed.resolve());
    req.once("end", () => accepted.resolve(res));
    req.resume();
  };
  const relay =
    protocol === "https:"
      ? await createHttpsChatRelay(t, receive)
      : await createChatRelayFixture(t, { current: receive });
  const response = startTimedChat(t, relay, onSseData);
  // Receipt of the entire POST distinguishes a silent server from a pending connection.
  const upstream = await accepted.promise;
  t.after(() => assert.equal(requests, 1, "the relay must not repeat the chat POST"));
  return { relay, response, upstream, upstreamClosed: closed.promise };
}

test("HTTP chat keeps the 600-second total deadline after connecting", async (t) => {
  const pastConnectMs = 10_001;
  const beforeDeadlineMs = 600_000 - revisionLookupMs - 1;
  const delayedJson = async (t: TestContext, protocol: ChatProtocol) => {
    const { relay, response, upstream } = await connectedChat(t, undefined, protocol);
    // A complete HTTPS POST proves secureConnect already fired. The connection
    // timer must not cut off a slow Gateway response.
    assert.equal(upstream.req.method, "POST");
    assert.equal(upstream.req.socket instanceof TLSSocket, protocol === "https:");
    t.mock.timers.tick(pastConnectMs);
    const json = '{"choices":[{"message":{"role":"assistant","content":"hello"}}]}';
    upstream.writeHead(200, { "content-type": "application/json" });
    upstream.end(json);
    const reply = await response;
    await observeRetryWindow(t);
    assert.equal(reply.status, 200);
    assert.equal(reply.reset, false);
    assert.equal(reply.body.toString(), json);
    assert.ok(relay.auditSink.events.some((e) => e.action === "openclaw.agents.chat.completed"));
  };
  await t.test("JSON still succeeds after the connection budget", deadlineTest, (t) =>
    delayedJson(t, "http:"),
  );
  await t.test("HTTPS JSON succeeds more than 10 seconds after secureConnect", deadlineTest, (t) =>
    delayedJson(t, "https:"),
  );

  await t.test("504 while waiting for headers", deadlineTest, async (t) => {
    const { relay, response, upstreamClosed } = await connectedChat(t);
    t.mock.timers.tick(beforeDeadlineMs);
    await expectChatDeadline(t, relay, response, upstreamClosed);
  });

  await t.test("interrupted SSE despite fresh progress", deadlineTest, async (t) => {
    const event = 'data: {"id":"chatcmpl-1","choices":[{"delta":{"content":"hello"}}]}\n\n';
    const initial = event.repeat(3);
    const final = event + "data: [DONE]\n\n";
    const prefix = Buffer.from(initial + final).subarray(0, -CONTRACT_RETAINED_TERMINAL_BYTES);
    const started = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    let received = 0;
    const { relay, response, upstream, upstreamClosed } = await connectedChat(t, (chunk) => {
      received += chunk.length;
      started.resolve();
      if (received >= prefix.length) {
        delivered.resolve();
      }
    });
    t.mock.timers.tick(pastConnectMs);
    upstream.writeHead(200, { "content-type": "text/event-stream" });
    upstream.write(initial);
    await Promise.race([started.promise, response]);
    assert.ok(received > 0 && received < prefix.length, "the caller must see live SSE data");

    // Leave the HTTP body open. Progress in the last millisecond must still reach
    // the caller, but cannot restart the budget or release the retained [DONE].
    t.mock.timers.tick(beforeDeadlineMs - pastConnectMs);
    upstream.write(final);
    await Promise.race([delivered.promise, response]);
    assert.equal(received, prefix.length, "SSE stopped before the total deadline");
    await expectChatDeadline(t, relay, response, upstreamClosed, prefix);
  });
});

test("HTTP chat enforces framing boundaries, header filtering, and native non-200/SSE-error audit outcomes", async (t) => {
  const handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void } = {
    current: (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    },
  };
  const { metrics, lines, auditSink, appPort, path, headers } = await createChatRelayFixture(
    t,
    handlerRef,
  );

  // Boundary sizes across 0, 127, 128, 129, 256 KiB - 1, 256 KiB, 256 KiB + 1, and single 300 KiB chunk.
  const sizes = [
    0,
    CONTRACT_RETAINED_TERMINAL_BYTES - 1,
    CONTRACT_RETAINED_TERMINAL_BYTES,
    CONTRACT_RETAINED_TERMINAL_BYTES + 1,
    CONTRACT_NON_STREAM_BUFFER_LIMIT_BYTES - 1,
    CONTRACT_NON_STREAM_BUFFER_LIMIT_BYTES,
    CONTRACT_NON_STREAM_BUFFER_LIMIT_BYTES + 1,
    300 * 1024,
  ];
  for (const size of sizes) {
    const payload = Buffer.alloc(size, 0x61);
    if (size >= 4) {
      payload.write("TAIL", size - 4, "ascii");
    }
    handlerRef.current = (req, res) => {
      req.resume();
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("retry-after", "7");
      res.setHeader("x-ratelimit-remaining-requests", "42");
      res.setHeader("x-upstream-secret", "must-strip");
      res.setHeader("set-cookie", "sid=must-strip");
      res.writeHead(200);
      if (size === CONTRACT_NON_STREAM_BUFFER_LIMIT_BYTES + 1) {
        // Multi-chunk crossing threshold to verify copied tail holdback and concatenation.
        res.write(payload.subarray(0, 100_000));
        res.write(payload.subarray(100_000, 260_000));
        res.end(payload.subarray(260_000));
      } else {
        res.end(payload);
      }
    };
    const reply = await sendRawChat(appPort, path, headers, {
      messages: [{ role: "user", content: `size-${size}` }],
    });
    assert.equal(reply.reset, false, `size=${size} should complete cleanly`);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, payload, `size=${size} must be byte-identical`);
    assert.equal(reply.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(reply.headers["retry-after"], "7");
    assert.equal(reply.headers["x-ratelimit-remaining-requests"], "42");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["x-upstream-secret"], undefined);
    assert.equal(reply.headers["set-cookie"], undefined);
    if (size <= CONTRACT_NON_STREAM_BUFFER_LIMIT_BYTES) {
      assert.equal(
        reply.headers["content-length"],
        String(size),
        `buffered size=${size} must emit exact content-length`,
      );
      assert.equal(reply.headers["transfer-encoding"], undefined);
    }
  }

  // Bodyless 204 must NOT receive a hand-set content-length header and must audit as failed.
  const auditBefore204 = auditSink.events.length;
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(204);
    res.end();
  };
  const reply204 = await sendRawChat(appPort, path, headers, {
    messages: [{ role: "user", content: "empty-204" }],
  });
  assert.equal(reply204.status, 204);
  assert.equal(reply204.headers["content-length"], undefined);
  assert.equal(reply204.body.length, 0);
  const failed204 = auditSink.events
    .slice(auditBefore204)
    .find((event) => event.action === "openclaw.agents.chat.failed");
  assert.ok(failed204, "non-200 native status must audit as failed, not completed");

  // Streamed request receiving native non-200 JSON must retain status/body without requiring [DONE].
  const auditBeforeStreamErr = auditSink.events.length;
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
    res.end(JSON.stringify({ error: { message: "rate limited" } }));
  };
  const replyStream429 = await sendRawChat(appPort, path, headers, {
    stream: true,
    messages: [{ role: "user", content: "stream-429" }],
  });
  assert.equal(replyStream429.reset, false);
  assert.equal(replyStream429.status, 429);
  assert.equal(replyStream429.headers["retry-after"], "3");
  assert.deepEqual(JSON.parse(replyStream429.body.toString("utf8")), {
    error: { message: "rate limited" },
  });
  assert.ok(
    auditSink.events
      .slice(auditBeforeStreamErr)
      .some((event) => event.action === "openclaw.agents.chat.failed"),
  );

  // SSE 200 containing a native error event ending in [DONE] must still audit as failed.
  const auditBeforeSseErr = auditSink.events.length;
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"error":{"message":"provider error"}}\n\n');
    res.end("data: [DONE]\n\n");
  };
  const replySseErr = await sendRawChat(appPort, path, headers, {
    stream: true,
    messages: [{ role: "user", content: "sse-native-error" }],
  });
  assert.equal(replySseErr.reset, false);
  assert.equal(replySseErr.status, 200);
  assert.match(replySseErr.body.toString("utf8"), /data: \[DONE\]/);
  assert.ok(
    auditSink.events
      .slice(auditBeforeSseErr)
      .some((event) => event.action === "openclaw.agents.chat.failed"),
  );

  assert.equal(
    lines.filter((line) => line.event === "http.chat_interrupted").length,
    0,
    "completed turns must not emit interruption logs",
  );
  const exposition = await metrics.exposition();
  assert.equal(
    metricValue(exposition, "occ_agent_chat_interruptions_total", {
      reason: "recheck_failed",
      stage: "pre_headers",
      service: "api",
    }),
    0,
  );
});

test("HTTP chat returns pre-header 502 before stalled terminal audit on final-check rejection and timeout", async (t) => {
  let releaseUpstream: (() => void) | undefined;
  let upstreamArrived: (() => void) | undefined;
  const handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void } = {
    current: (req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.write(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "SECRET" } }] }),
      );
      upstreamArrived?.();
      new Promise<void>((resolve) => {
        releaseUpstream = resolve;
      }).then(() => res.end());
    },
  };
  const { f, namespace, metrics, lines, auditSink, appPort, path, withHost } =
    await createChatRelayFixture(t, handlerRef);
  t.after(() => releaseUpstream?.());

  // Create a dedicated member with interact permission so we can revoke their binding mid-turn.
  const member = await f.createNamespaceMember("chat-revoke-user", namespace.id, [
    ["interact", "agent"],
  ]);
  const memberSession = await f.signIn(member.credentials);
  const memberHeaders = withHost(authenticatedHeaders(memberSession));

  const arrived = new Promise<void>((resolve) => {
    upstreamArrived = resolve;
  });
  auditSink.arm("openclaw.agents.chat.interrupted");
  const pendingChat = sendRawChat(appPort, path, memberHeaders, {
    messages: [{ role: "user", content: "revoke-me" }],
  });
  await arrived;
  // Revoke the member's binding in the live IAM policy while the upstream holds the response.
  const bindingIndex = f.policy.bindings.findIndex(
    (entry) => entry.subjectId === member.principal.id,
  );
  assert.notEqual(bindingIndex, -1, "member binding must exist before revocation");
  f.policy.bindings.splice(bindingIndex, 1);
  releaseUpstream?.();

  // The client must receive 502 with 0 leaked body bytes BEFORE the stalled audit gate releases!
  const reply = await pendingChat;
  assert.equal(reply.reset, false);
  assert.equal(reply.status, 502);
  const parsed = JSON.parse(reply.body.toString("utf8")) as { error: { code: string } };
  assert.equal(parsed.error.code, "BAD_GATEWAY");
  assert.ok(!reply.body.toString("utf8").includes("SECRET"), "0 upstream bytes may leak");
  assert.equal(
    auditSink.events.filter((e) => e.action === "openclaw.agents.chat.interrupted").length,
    0,
    "502 must be delivered before terminal audit finishes",
  );
  const interruptedLog = lines.find(
    (line) => line.event === "http.chat_interrupted" && line.reason === "recheck_failed",
  );
  assert.ok(interruptedLog, "http.chat_interrupted must fire before audit completes");
  assert.equal(interruptedLog.stage, "pre_headers");
  assert.equal(interruptedLog.status, 502);
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "recheck_failed",
      stage: "pre_headers",
      service: "api",
    }),
    1,
  );
  await auditSink.reached;
  auditSink.release();
  const auditRow = await waitFor("interrupted audit row after release", () =>
    auditSink.events.find((event) => event.action === "openclaw.agents.chat.interrupted"),
  );
  assert.equal(auditRow.details?.interruptionReason, "recheck_failed");

  // Fault-injected 5-second final check timeout (single timeout test in this lane).
  const adminSession = await f.signIn(f.credentials);
  const adminHeaders = withHost(authenticatedHeaders(adminSession));
  let resolveCount = 0;
  const origResolve = f.controller.resolveAgentChat.bind(f.controller);
  const mockResolve = t.mock.method(
    f.controller,
    "resolveAgentChat",
    async (...args: Parameters<typeof origResolve>) => {
      resolveCount += 1;
      if (resolveCount === 2) {
        // Stall final check past the 5-second deadline.
        await delay(7_000);
      }
      return origResolve(...args);
    },
  );
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "STALLED" } }] }));
  };
  const started = performance.now();
  const timedOut = await sendRawChat(appPort, path, adminHeaders, {
    messages: [{ role: "user", content: "stall-final-check" }],
  });
  const elapsedMs = performance.now() - started;
  mockResolve.mock.restore();

  assert.equal(timedOut.reset, false);
  assert.equal(timedOut.status, 502);
  assert.ok(elapsedMs >= 4_500 && elapsedMs < 9_500, `expected ~5s timeout, got ${elapsedMs}ms`);
  assert.ok(!timedOut.body.toString("utf8").includes("STALLED"));
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "recheck_timeout",
      stage: "pre_headers",
      service: "api",
    }),
    1,
  );
  const timeoutAudit = [...auditSink.events]
    .reverse()
    .find((event) => event.action === "openclaw.agents.chat.interrupted");
  assert.equal(timeoutAudit?.details?.interruptionReason, "recheck_timeout");
});

test("HTTP chat withholds 128 terminal bytes post-headers, logs before stalled audit, and classifies truncation/disconnect", async (t) => {
  const handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void } = {
    current: (_req, res) => {
      res.writeHead(200);
      res.end();
    },
  };
  const { f, metrics, lines, auditSink, appPort, path, headers } = await createChatRelayFixture(
    t,
    handlerRef,
  );

  // 1) Oversized (> 256 KiB) non-streamed reply + final-check failure + stalled audit.
  const marker = "TERMINAL_SECRET_MARKER_MUST_NOT_LEAK";
  const oversized = Buffer.alloc(300 * 1024, 0x78);
  oversized.write(marker, oversized.length - marker.length, "ascii");
  let callIndex = 0;
  const origResolve = f.controller.resolveAgentChat.bind(f.controller);
  const failFinal = t.mock.method(
    f.controller,
    "resolveAgentChat",
    async (...args: Parameters<typeof origResolve>) => {
      callIndex += 1;
      if (callIndex === 2) {
        return { ...(await origResolve(...args)), endpoint: { status: "unavailable" as const } };
      }
      return origResolve(...args);
    },
  );
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(oversized);
  };
  const completedBefore = lines.filter((l) => l.event === "http.completed").length;
  const httpCountBefore =
    optionalMetricValue(await metrics.exposition(), "occ_http_requests_total", {
      route: "/agents/:agentId/chat",
      method: "POST",
      status_class: "2xx",
      service: "api",
    }) ?? 0;
  auditSink.arm("openclaw.agents.chat.interrupted");
  const oversizedReply = await sendRawChat(appPort, path, headers, {
    messages: [{ role: "user", content: "oversized-fail" }],
  });
  failFinal.mock.restore();

  assert.equal(oversizedReply.reset, true, "post-headers failure must reset socket");
  assert.ok(
    oversizedReply.body.length <= oversized.length - CONTRACT_RETAINED_TERMINAL_BYTES,
    `at least 128 terminal bytes must be withheld (got ${oversizedReply.body.length} of ${oversized.length})`,
  );
  assert.ok(!oversizedReply.body.toString("ascii").includes(marker));
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "recheck_failed",
      stage: "post_headers",
      service: "api",
    }),
    1,
    "metric must increment before stalled audit completes",
  );
  assert.equal(
    lines.filter((l) => l.event === "http.completed").length,
    completedBefore,
    "post-headers destroyed reply must not log http.completed",
  );
  assert.equal(
    optionalMetricValue(await metrics.exposition(), "occ_http_requests_total", {
      route: "/agents/:agentId/chat",
      method: "POST",
      status_class: "2xx",
      service: "api",
    }) ?? 0,
    httpCountBefore,
    "post-headers destroyed reply must not increment occ_http_requests_total",
  );
  await auditSink.reached;
  auditSink.release();
  await waitFor("oversized interrupted audit row", () =>
    auditSink.events.find(
      (event) =>
        event.action === "openclaw.agents.chat.interrupted" &&
        event.details?.interruptionReason === "recheck_failed",
    ),
  );

  // 2) Streamed SSE missing [DONE] -> upstream_truncated (post_headers).
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    res.end();
  };
  const truncatedReply = await sendRawChat(appPort, path, headers, {
    stream: true,
    messages: [{ role: "user", content: "sse-truncated" }],
  });
  assert.equal(truncatedReply.reset, true);
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "upstream_truncated",
      stage: "post_headers",
      service: "api",
    }),
    1,
  );

  // 3) Client disconnect AFTER upstream arrival handshake -> client_disconnect (deterministic).
  let holdRes: ServerResponse | undefined;
  let reachedUpstream: (() => void) | undefined;
  const upstreamWait = new Promise<void>((resolve) => {
    reachedUpstream = resolve;
  });
  handlerRef.current = (req, res) => {
    req.resume();
    holdRes = res;
    reachedUpstream?.();
  };
  const disconnectCall = startRawChat(appPort, path, headers, {
    messages: [{ role: "user", content: "disconnect-me" }],
  });
  await withTimeout("upstream arrival before client disconnect", upstreamWait);
  disconnectCall.abort();
  const disconnectedReply = await disconnectCall.response;
  assert.equal(disconnectedReply.reset, true);
  await waitFor("client_disconnect interruption metric", async () =>
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "client_disconnect",
      stage: "pre_headers",
      service: "api",
    }) === 1
      ? true
      : undefined,
  );
  holdRes?.destroy();
});

test("HTTP chat handles real TCP backpressure disconnect, throwing telemetry teardown, and single-owner reason consistency", async (t) => {
  const handlerRef: { current: (req: IncomingMessage, res: ServerResponse) => void } = {
    current: (_req, res) => {
      res.writeHead(200);
      res.end();
    },
  };
  const { f, metrics, lines, auditSink, appPort, path, headers } = await createChatRelayFixture(
    t,
    handlerRef,
  );

  // 1) Genuine TCP backpressure on a continuous streamed response with a paused client socket
  // (no patching of raw.write or raw.end): wait until kernel/Node socket buffers actually push
  // back before disconnecting mid-stream so large loopback buffers never drain the stream early.
  const largeSseChunk = Buffer.from(
    `data: ${JSON.stringify({ choices: [{ delta: { content: "b".repeat(64 * 1024) } }] })}\n\n`,
  );
  const backpressureHit = Promise.withResolvers<void>();
  let upstreamClosedResolve!: () => void;
  const upstreamClosed = new Promise<void>((resolve) => {
    upstreamClosedResolve = resolve;
  });
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    const pump = () => {
      while (!res.destroyed) {
        if (!res.write(largeSseChunk)) {
          backpressureHit.resolve();
          res.once("drain", pump);
          return;
        }
      }
    };
    res.once("close", () => {
      backpressureHit.resolve();
      upstreamClosedResolve();
    });
    pump();
  };

  const bpAuditBefore = auditSink.events.length;
  const bpCompletedBefore = lines.filter(
    (l) => l.event === "http.completed" && l.route === "/agents/:agentId/chat",
  ).length;
  const bpHttpBefore =
    optionalMetricValue(await metrics.exposition(), "occ_http_requests_total", {
      route: "/agents/:agentId/chat",
      method: "POST",
      status_class: "2xx",
      service: "api",
    }) ?? 0;

  await withTimeout(
    "paused-client real TCP backpressure disconnect",
    new Promise<void>((resolve) => {
      const payload = JSON.stringify({
        stream: true,
        messages: [{ role: "user", content: "real-backpressure-disconnect" }],
      });
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port: appPort,
          method: "POST",
          path,
          headers: {
            ...headers,
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
        },
        (res) => {
          assert.equal(res.statusCode, 200);
          // Pause reading so TCP kernel buffers fill naturally until upstream write() returns
          // false, then tear down the real client socket.
          res.pause();
          void backpressureHit.promise.then(() => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on("error", () => {
        // Expected after req.destroy()
      });
      req.end(payload);
    }),
  );
  await withTimeout("upstream teardown after client disconnect", upstreamClosed);

  const bpAudit = await waitFor("backpressure disconnect audit row", () =>
    auditSink.events
      .slice(bpAuditBefore)
      .find((event) => event.action === "openclaw.agents.chat.interrupted"),
  );
  assert.equal(bpAudit.details?.interruptionReason, "client_disconnect");
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "client_disconnect",
      stage: "post_headers",
      service: "api",
    }),
    1,
  );
  assert.equal(
    lines.filter((l) => l.event === "http.completed" && l.route === "/agents/:agentId/chat").length,
    bpCompletedBefore,
    "real post-header disconnect must not log http.completed",
  );
  assert.equal(
    optionalMetricValue(await metrics.exposition(), "occ_http_requests_total", {
      route: "/agents/:agentId/chat",
      method: "POST",
      status_class: "2xx",
      service: "api",
    }) ?? 0,
    bpHttpBefore,
    "real post-header disconnect must not increment occ_http_requests_total",
  );

  // 2) Telemetry failure inside onInterrupted must NEVER leave a post-header reply hanging open.
  const throwingMetric = t.mock.method(metrics, "observeChatInterruption", () => {
    throw new Error("simulated telemetry sink failure");
  });
  let resolveIndex = 0;
  const origResolve = f.controller.resolveAgentChat.bind(f.controller);
  const failFinalCheck = t.mock.method(
    f.controller,
    "resolveAgentChat",
    async (...args: Parameters<typeof origResolve>) => {
      resolveIndex += 1;
      if (resolveIndex === 2) {
        return { ...(await origResolve(...args)), endpoint: { status: "unavailable" as const } };
      }
      return origResolve(...args);
    },
  );
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(256) } }] })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
  };
  const throwAuditBefore = auditSink.events.length;
  const throwReply = await withTimeout(
    "post-header socket teardown when telemetry throws",
    sendRawChat(appPort, path, headers, {
      stream: true,
      messages: [{ role: "user", content: "telemetry-throws" }],
    }),
  );
  throwingMetric.mock.restore();
  failFinalCheck.mock.restore();
  assert.equal(
    throwReply.reset,
    true,
    "post-header reply must still be destroyed when onInterrupted throws",
  );
  assert.ok(!throwReply.body.toString("utf8").includes("[DONE]"));
  const throwAudit = await waitFor("telemetry-throw interrupted audit row", () =>
    auditSink.events
      .slice(throwAuditBefore)
      .find((event) => event.action === "openclaw.agents.chat.interrupted"),
  );
  assert.equal(throwAudit.details?.interruptionReason, "recheck_failed");

  // 3) First-cause-wins consistency: when final check rejects and the client socket also tears
  // down immediately, the first recorded cause (recheck_failed) must not be overwritten by
  // subsequent close (client_disconnect), emitting exactly one log, counter, and audit row.
  let releaseReject!: () => void;
  let checkEnteredResolve!: () => void;
  const checkEntered = new Promise<void>((resolve) => {
    checkEnteredResolve = resolve;
  });
  let checkCall = 0;
  const rejectFinal = t.mock.method(
    f.controller,
    "resolveAgentChat",
    async (...args: Parameters<typeof origResolve>) => {
      checkCall += 1;
      if (checkCall === 2) {
        checkEnteredResolve();
        await new Promise<void>((resolve) => {
          releaseReject = resolve;
        });
        throw new Error("final check rejected");
      }
      return origResolve(...args);
    },
  );
  handlerRef.current = (req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };
  const ownerLogsBefore = lines.filter((l) => l.event === "http.chat_interrupted").length;
  const ownerAuditBefore = auditSink.events.length;
  const recheckCountBefore = metricValue(
    await metrics.exposition(),
    "occ_agent_chat_interruptions_total",
    { reason: "recheck_failed", stage: "pre_headers", service: "api" },
  );
  const ownerCall = startRawChat(appPort, path, headers, {
    messages: [{ role: "user", content: "first-cause-wins" }],
  });
  await withTimeout("final check entry", checkEntered);
  // Reject check first so recheck_failed is recorded synchronously, then tear down socket.
  releaseReject();
  ownerCall.abort();
  await withTimeout("first-cause-wins response", ownerCall.response);
  rejectFinal.mock.restore();

  const ownerAudit = await waitFor("first-cause-wins terminal audit", () =>
    auditSink.events
      .slice(ownerAuditBefore)
      .find((event) => event.action === "openclaw.agents.chat.interrupted"),
  );
  const ownerLogs = lines.filter((l) => l.event === "http.chat_interrupted").slice(ownerLogsBefore);
  assert.equal(ownerLogs.length, 1, "must emit exactly one http.chat_interrupted log");
  assert.equal(ownerLogs[0]?.reason, "recheck_failed");
  assert.equal(ownerAudit.details?.interruptionReason, "recheck_failed");
  assert.equal(
    metricValue(await metrics.exposition(), "occ_agent_chat_interruptions_total", {
      reason: "recheck_failed",
      stage: "pre_headers",
      service: "api",
    }),
    recheckCountBefore + 1,
  );
});
