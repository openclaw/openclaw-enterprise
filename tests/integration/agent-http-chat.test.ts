import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type { AgentRevision } from "../../packages/contracts/src/index.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { createConsoleAppFixture, memberRole } from "../helpers/console-app.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { listen } from "../helpers/listen.ts";
import { waitUntil, within } from "../helpers/wait-for.ts";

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

test("HTTP chat records the reason for interruption during the final permission check", async (t) => {
  const f = await createConsoleAppFixture(t);
  await f.bootstrap();
  const namespace = await f.createNamespace("HTTP chat rechecks", { ready: true });
  const agent = await f.createAgent(
    namespace.id,
    "HTTP chat rechecks",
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
  let forwarded = false;
  const port = await listen(
    t,
    createServer((request, response) => {
      request.resume();
      forwarded = true;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end('data: {"id":"completion-1"}\n\ndata: [DONE]\n\n');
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
      t.after(() => client.abort());
      const result = f.fetch(
        new Request(new URL(path, f.origin), {
          method: "POST",
          headers: authenticatedHeaders(session, { "content-type": "application/json" }),
          body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], stream: true }),
          signal: client.signal,
        }),
      );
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
        client.abort();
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

test("HTTP chat streaming distinguishes SSE error frames from truncated streams", async (t) => {
  const f = await createConsoleAppFixture(t);
  await f.bootstrap();
  const namespace = await f.createNamespace("HTTP chat SSE audit", { ready: true });
  const agent = await f.createAgent(
    namespace.id,
    "HTTP chat SSE Agent",
    createHarnessConfiguration("openclaw", "gpt-4.1"),
    { executionMode: "embedded" },
  );
  const { revision } = await f.seedActiveAgentRevision(namespace.id, agent.id);
  const member = await f.createNamespaceMember("chat-sse-member", namespace.id, [
    ["read", "agent"],
    ["operate", "agent"],
  ]);
  const session = await f.signIn(member.credentials);
  const path = `/agents/${agent.id}/chat`;
  let streamBody = "";
  const port = await listen(
    t,
    createServer((request, response) => {
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(streamBody);
    }),
  );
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

  // An SSE error frame ending with [DONE] completes the HTTP stream as a recorded chat failure.
  const errorStart = f.auditSink.events.length;
  streamBody = 'data: {"error":{"message":"upstream failure"}}\n\ndata: [DONE]\n\n';
  const failedResponse = await f.fetch(
    new Request(new URL(path, f.origin), {
      method: "POST",
      headers: authenticatedHeaders(session, { "content-type": "application/json" }),
      body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], stream: true }),
    }),
  );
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
    f
      .fetch(
        new Request(new URL(path, f.origin), {
          method: "POST",
          headers: authenticatedHeaders(session, { "content-type": "application/json" }),
          body: JSON.stringify({ messages: [{ role: "user", content: "Hello" }], stream: true }),
        }),
      )
      .then((response) => response.text()),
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
