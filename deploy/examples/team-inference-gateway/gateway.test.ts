import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test, type TestContext } from "node:test";

import { gateway } from "./gateway.ts";

const settings = {
  workspaceHost: "adb-1234567890123456.12.azuredatabricks.net",
  model: "catalog.schema.team_model",
  teamKey: randomBytes(32).toString("base64url"),
  tenantId: randomUUID(),
  clientId: randomUUID(),
  entraClientSecret: "synthetic+&=% /",
};

function token(n: number) {
  return Response.json({
    access_token: "test-" + n,
    token_type: "Bearer",
    expires_in: 4500,
    ext_expires_in: 9000,
  });
}

async function start(
  t: TestContext,
  inference = () => Response.json({ object: "response" }),
  team = settings,
  exchange: (n: number) => Response | Promise<Response> = token,
) {
  const calls: Request[] = [];
  let exchanges = 0;
  const server = gateway(team, async (url, init) => {
    const req = new Request(url, init);
    calls.push(req);
    if (new URL(req.url).hostname === "login.microsoftonline.com") {
      return exchange(++exchanges);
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
    key = team.teamKey,
    path = "/v1/responses",
  ) {
    return fetch("http://127.0.0.1:" + port + path, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        Cookie: "private",
        "Databricks-Model-Provider-Service": "untrusted",
        "X-Databricks-AI-Gateway-Token": "untrusted",
      },
      body: JSON.stringify({ model: team.model, input: "hello", ...overrides }),
    });
  }
  return { calls, post, server };
}

test("refuse untrusted destinations and invalid settings before listening", () => {
  for (const override of [
    { workspaceHost: "example.cloud.databricks.com" },
    { workspaceHost: "adb-1.2.azuredatabricks.net.evil.invalid" },
    { workspaceHost: "attacker.invalid/path.azuredatabricks.net" },
    { tenantId: "common" },
    { tenantId: settings.tenantId + "/other" },
    { clientId: "not-an-application-id" },
    { entraClientSecret: " " },
    { entraClientSecret: settings.teamKey },
    { teamKey: "" },
    { model: "other" },
  ]) {
    assert.throws(() => gateway({ ...settings, ...override }), /Check the/);
  }
});

test("refuse before contacting Entra or the workspace", async (t) => {
  const { calls, post } = await start(t);
  assert.equal((await post({}, randomBytes(32).toString("base64url"))).status, 401);
  assert.equal((await post({}, settings.teamKey, "/v1/responses?target=other")).status, 404);
  assert.equal((await post({ model: "other.team.model" })).status, 403);
  for (const type of ["mcp", "custom", "web_search"]) {
    assert.equal((await post({ tools: [{ type, name: "exec" }] })).status, 400);
  }
  assert.equal((await post({ tool_choice: { type: "web_search" } })).status, 400);
  assert.equal((await post({ input: "x".repeat(1048576) })).status, 413);
  assert.equal((await post({ base_url: "https://other.invalid" })).status, 400);
  assert.equal(calls.length, 0);
});

test("isolate credentials, share renewal and expire early", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // Keep both requests in flight so a cache alone cannot satisfy this check.
  const pending = Promise.withResolvers<Response>();
  const { calls, post, server } = await start(t, undefined, settings, (n) =>
    n === 1 ? pending.promise : token(n),
  );
  let bodies = 0;
  server.on("request", (req) =>
    req.once("end", () => {
      if (++bodies === 2) {
        setImmediate(() => pending.resolve(token(1)));
      }
    }),
  );
  const replies = await Promise.all([post(), post()]);
  for (const reply of replies) {
    assert.deepEqual(await reply.json(), { object: "response" });
  }
  // Even a normal 75-minute Entra token outlives a one-hour cache.
  t.mock.timers.tick(4439999);
  assert.equal((await post()).status, 200);
  t.mock.timers.tick(1);
  assert.equal((await post()).status, 200);
  assert.deepEqual(
    calls.map((req) => req.headers.get("authorization")),
    [null, "Bearer test-1", "Bearer test-1", "Bearer test-1", null, "Bearer test-2"],
  );
  for (const req of calls) {
    assert.equal(req.method, "POST");
    assert.equal(req.redirect, "error");
    assert.equal(req.headers.has("cookie"), false);
    assert.equal(req.headers.has("databricks-model-provider-service"), false);
    assert.equal(req.headers.has("x-databricks-ai-gateway-token"), false);
    if (!req.headers.has("authorization")) {
      assert.equal(
        req.url,
        "https://login.microsoftonline.com/" + settings.tenantId + "/oauth2/v2.0/token",
      );
      assert.match(req.headers.get("content-type") ?? "", /^application\/x-www-form-urlencoded/);
      const fields = new URLSearchParams(await req.text());
      assert.equal(fields.size, 4);
      assert.deepEqual(Object.fromEntries(fields), {
        grant_type: "client_credentials",
        scope: "2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default",
        client_id: settings.clientId,
        client_secret: settings.entraClientSecret,
      });
    } else {
      assert.equal(req.url, "https://" + settings.workspaceHost + "/ai-gateway/codex/v1/responses");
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
    await assert.rejects(reader.read(), /terminated/);
  },
);

test("pass a Codex function request and its streamed result without client metadata", async (t) => {
  const request = {
    stream: true,
    input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }],
    tools: [
      { type: "function", name: "local_fixture", parameters: { type: "object", properties: {} } },
    ],
    tool_choice: "auto",
    parallel_tool_calls: true,
    reasoning: { effort: "medium" },
    store: false,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: "synthetic-cache",
  };
  const { calls, post } = await start(
    t,
    () =>
      new Response(
        'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"local_fixture","arguments":"{}","call_id":"call_1"}}\n\n' +
          'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      ),
  );
  const reply = await post({ ...request, client_metadata: { "x-codex-session-id": "private" } });
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /"call_id":"call_1"/);
  assert.deepEqual(await calls[1]!.json(), { model: settings.model, ...request });
});

test("isolate two teams even when both use the same workspace", async (t) => {
  const other = {
    ...settings,
    clientId: randomUUID(),
    entraClientSecret: "second+synthetic",
    teamKey: randomBytes(32).toString("base64url"),
    model: "catalog.other.model",
  };
  const a = await start(t);
  const b = await start(t, undefined, other, () =>
    Response.json({
      access_token: "other-team",
      token_type: "Bearer",
      expires_in: 3599,
    }),
  );
  assert.equal((await a.post({}, other.teamKey)).status, 401);
  assert.equal((await b.post({}, settings.teamKey)).status, 401);
  assert.equal((await a.post({ model: other.model })).status, 403);
  assert.equal((await b.post({ model: settings.model })).status, 403);
  assert.equal(a.calls.length + b.calls.length, 0);
  for (const reply of await Promise.all([a.post(), b.post(), a.post(), b.post()])) {
    assert.equal(reply.status, 200);
  }
  for (const [team, { calls }, token] of [
    [settings, a, "test-1"],
    [other, b, "other-team"],
  ] as const) {
    assert.equal(calls.length, 3);
    const form = new URLSearchParams(await calls[0]!.text());
    assert.equal(form.get("client_id"), team.clientId);
    assert.equal(form.get("client_secret"), team.entraClientSecret);
    for (const req of calls.slice(1)) {
      assert.equal(req.headers.get("authorization"), "Bearer " + token);
      assert.deepEqual(await req.json(), { model: team.model, input: "hello" });
    }
  }
});

test("refuse invalid token responses without forwarding diagnostics or caching failures", async (t) => {
  const invalid = [
    { expires_in: 60 },
    { expires_in: 86401 },
    { expires_in: 3599.5 },
    { expires_in: "3600" },
    { token_type: "Basic" },
    { access_token: "" },
    { access_token: "abc\r\nX-Test: injected" },
    { refresh_token: "unexpected" },
    { error: "invalid_client" },
  ];
  const { post, calls } = await start(t, undefined, settings, (n) =>
    Response.json({
      access_token: "private",
      token_type: "Bearer",
      expires_in: 3600,
      ...invalid[n - 1],
    }),
  );
  for (let i = 0; i < invalid.length; i++) {
    const reply = await post();
    assert.equal(reply.status, 502);
    assert.equal(await reply.text(), "");
  }
  assert.equal(calls.length, invalid.length);
  assert.ok(calls.every((req) => new URL(req.url).hostname === "login.microsoftonline.com"));
  assert.equal((await post()).status, 200);
});

test("suppress issuer and workspace redirects and error bodies", async (t) => {
  const redirect = () =>
    new Response("private", { status: 307, headers: { Location: "https://other.invalid/" } });
  const { post, calls } = await start(t, redirect, settings, (n) =>
    n === 1
      ? redirect()
      : Response.json({ access_token: "private", token_type: "Bearer", expires_in: 3600 }),
  );
  for (const expected of [1, 3]) {
    const reply = await post();
    assert.equal(reply.status, 502);
    assert.equal(await reply.text(), "");
    assert.equal(reply.headers.has("location"), false);
    assert.equal(calls.length, expected);
  }
  assert.ok(calls.every((req) => req.redirect === "error"));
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
