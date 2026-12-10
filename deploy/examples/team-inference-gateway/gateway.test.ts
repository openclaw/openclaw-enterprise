import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";

import { gateway } from "./gateway.ts";

const settings = {
  workspaceHost: "example.cloud.databricks.com",
  model: "catalog.schema.team_model",
  teamKey: randomBytes(32).toString("base64url"),
  clientId: "test-client",
  clientSecret: "synthetic",
};

async function start(
  t: TestContext,
  inference = () => Response.json({ object: "response" }),
  lifetime = 3600,
) {
  const calls: Request[] = [];
  let exchanges = 0;
  const server = gateway(settings, async (url, init) => {
    const req = new Request(url, init);
    calls.push(req);
    if (req.url.endsWith("/oidc/v1/token")) {
      exchanges++;
      return Response.json({
        access_token: "test-" + exchanges,
        token_type: "Bearer",
        expires_in: lifetime,
      });
    }
    return inference();
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const port = address.port;
  function post(
    overrides: Record<string, unknown> = {},
    key = settings.teamKey,
    path = "/v1/responses",
  ) {
    return fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Cookie: "private",
        "Databricks-Model-Provider-Service": "untrusted",
      },
      body: JSON.stringify({ model: settings.model, input: "hello", ...overrides }),
    });
  }
  return { calls, post };
}

test("refuse before contacting the workspace", async (t) => {
  assert.throws(() =>
    gateway({ ...settings, workspaceHost: "attacker.invalid/path.cloud.databricks.com" }),
  );
  assert.throws(() => gateway({ ...settings, teamKey: "" }));
  const { calls, post } = await start(t);
  assert.equal((await post({}, randomBytes(32).toString("base64url"))).status, 401);
  assert.equal((await post({}, settings.teamKey, "/v1/responses?target=other")).status, 404);
  assert.equal((await post({ model: "other.team.model" })).status, 403);
  assert.equal((await post({ tools: [{ type: "mcp" }] })).status, 400);
  assert.equal((await post({ input: "x".repeat(1048576) })).status, 413);
  assert.equal((await post({ base_url: "https://other.invalid" })).status, 400);
  assert.equal(calls.length, 0);
});

test("isolate credentials, share renewal and expire early", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { calls, post } = await start(t);
  const replies = await Promise.all([post(), post()]);
  for (const reply of replies) {
    assert.deepEqual(await reply.json(), { object: "response" });
  }
  t.mock.timers.tick(3540000);
  assert.equal((await post()).status, 200);
  assert.deepEqual(
    calls.map((req) => req.headers.get("authorization")),
    [
      "Basic " + Buffer.from("test-client:synthetic").toString("base64"),
      "Bearer test-1",
      "Bearer test-1",
      "Basic " + Buffer.from("test-client:synthetic").toString("base64"),
      "Bearer test-2",
    ],
  );
  for (const req of calls) {
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.has("cookie"), false);
    assert.equal(req.headers.has("databricks-model-provider-service"), false);
    if (req.headers.get("authorization")?.startsWith("Basic ")) {
      assert.equal(req.url, "https://example.cloud.databricks.com/oidc/v1/token");
      assert.equal(await req.text(), "grant_type=client_credentials&scope=all-apis");
    } else {
      assert.equal(req.url, "https://example.cloud.databricks.com/ai-gateway/mlflow/v1/responses");
      assert.deepEqual(await req.json(), { model: settings.model, input: "hello" });
    }
  }
});

test("hide rejected upstream content and renew only on the next request", async (t) => {
  let attempts = 0;
  const { calls, post } = await start(t, () =>
    ++attempts === 1
      ? new Response("private", { status: 401, headers: { "Set-Cookie": "private" } })
      : Response.json({ object: "response" }),
  );
  const first = await post();
  assert.equal(first.status, 502);
  assert.equal(await first.text(), "");
  assert.equal(first.headers.has("set-cookie"), false);
  assert.equal(attempts, 1);
  assert.equal((await post()).status, 200);
  assert.equal(calls.at(-1)?.headers.get("authorization"), "Bearer test-2");
});

test(
  "deliver the first SSE event while the upstream is still open",
  { timeout: 5000 },
  async (t) => {
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const { post } = await start(
      t,
      () =>
        new Response(stream.readable, {
          headers: { "Content-Type": "text/event-stream; charset=utf-8", "X-Private": "hidden" },
        }),
    );
    const pending = post({ stream: true });
    const event = 'data: {"type":"response.output_text.delta","delta":"hi"}\r\n\r\n';
    await writer.write(Buffer.from(event.slice(0, 15)));
    await writer.write(Buffer.from(event.slice(15)));
    const reply = await pending;
    assert.equal(reply.headers.has("x-private"), false);
    assert.equal(reply.headers.get("content-type"), "text/event-stream");
    const reader = reply.body!.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /"delta":"hi"/);
    await writer.write(Buffer.from('data: {"type":"error","message":"private"}\n\n'));
    await assert.rejects(reader.read());
  },
);

test("fail closed on a token already in the renewal window", async (t) => {
  const { calls, post } = await start(t, undefined, 30);
  const reply = await post();
  assert.equal(reply.status, 502);
  assert.equal(await reply.text(), "");
  assert.deepEqual(
    calls.map((req) => req.url),
    ["https://example.cloud.databricks.com/oidc/v1/token"],
  );
});

test("require a terminal response event even when the provider sends [DONE]", async (t) => {
  const delta = 'data: {"type":"response.output_text.delta","delta":"part"}\n\n';
  const done = "data: [DONE]\n\n";
  let stream: string | ReadableStream<Uint8Array> = "";
  const { post } = await start(
    t,
    () =>
      new Response(stream, {
        headers: { "Content-Type": "text/event-stream" },
      }),
  );
  const complete = 'data: {"type":"response.completed"}';
  for (const invalid of [
    "",
    delta,
    done,
    delta + done,
    " ".repeat(1048577) + "\n" + complete + "\n\n",
    delta + complete + "\n",
    delta + complete + "\r\n",
    complete + "\n" + complete + "\n\n",
    complete + "\n\ndata: [DONE]\n",
  ]) {
    stream = invalid;
    await assert.rejects(async () => {
      const reply = await post({ stream: true });
      if (reply.status === 502) throw new Error("stream rejected");
      await reply.text();
    }, /stream rejected|terminated|fetch failed/);
  }
  for (const newline of ["\n", "\r\n"]) {
    stream = new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(complete + newline));
        controller.enqueue(Buffer.from(newline));
        controller.close();
      },
    });
    assert.match(await (await post({ stream: true })).text(), /event: response.completed/);
  }
  for (const status of ["completed", "incomplete"]) {
    stream =
      delta + 'data: {"type":"response.' + status + '"}\n\n' + (status === "completed" ? done : "");
    const reply = await post({ stream: true });
    assert.equal(reply.status, 200);
    assert.ok((await reply.text()).includes("event: response." + status));
  }
});
