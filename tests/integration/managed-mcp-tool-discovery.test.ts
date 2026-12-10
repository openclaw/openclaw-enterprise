import assert from "node:assert/strict";
import test from "node:test";
import { listManagedMcpToolNames } from "../../apps/controller/src/connections/mcp-tool-discovery.ts";
import { asRecord } from "../../packages/utils/src/index.ts";

const url = "https://tools.example/api/mcp/v1";
const token = "fixture:mcp-discovery-token";

async function checkDiscovery(accessToken: string | null, postOnly = false) {
  const calls: string[] = [];
  let guardedRequests = 0;
  let resolutions = 0;
  const result = await listManagedMcpToolNames(url, accessToken, undefined, {
    ...(postOnly && { allowedMethods: ["POST"] }),
    async beforeRequest() {
      guardedRequests++;
    },
    async resolveHost(host) {
      assert.equal(host, "tools.example");
      resolutions++;
      return [{ address: "8.8.8.8", family: 4 }];
    },
    async fetch(target, request) {
      assert(target instanceof URL);
      assert.equal(target.href, url);
      assert(request);
      assert.equal(request.credentials, "omit");
      assert.equal(request.redirect, "error");
      const headers = new Headers(request.headers);
      assert.equal(
        headers.get("Authorization"),
        accessToken === null ? null : `Bearer ${accessToken}`,
      );
      assert.equal(headers.get("Cookie"), null);
      if (request.method === "GET" || request.method === "DELETE") {
        assert.equal(headers.get("mcp-session-id"), "fixture-session");
        assert.equal(request.body, undefined);
        calls.push(request.method);
        return new Response(null, { status: 405 });
      }

      assert(typeof request.body === "string");
      const parsed: unknown = JSON.parse(request.body);
      const body = asRecord(parsed);
      assert(body && typeof body.method === "string");
      calls.push(body.method);
      if (body.method === "initialize") {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-11-25",
              capabilities: { tools: {} },
              serverInfo: { name: "Document MCP fixture", version: "1" },
            },
          },
          { headers: { "mcp-session-id": "fixture-session", "set-cookie": "session=ignored" } },
        );
      }
      assert.equal(headers.get("mcp-session-id"), "fixture-session");
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      assert.equal(body.method, "tools/list");
      const params = asRecord(body.params);
      assert(body.params === undefined || params);
      const secondPage = params?.cursor === "next";
      const payload = {
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            {
              name: secondPage ? "create_document" : "search_documents",
              inputSchema: { type: "object" },
            },
          ],
          ...(secondPage ? {} : { nextCursor: "next" }),
        },
      };
      return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  assert.deepEqual([...result], ["search_documents", "create_document"]);
  assert.equal(resolutions, 1);
  assert.equal(guardedRequests, calls.length);
  assert.deepEqual(
    calls.filter((method) => method !== "GET"),
    [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/list",
      ...(postOnly ? [] : ["DELETE"]),
    ],
  );
  if (postOnly) {
    assert.ok(!calls.includes("GET"));
  }
}

test("MCP discovery reads tool names using one pinned authenticated session", async () => {
  await checkDiscovery(token);
});

test("public MCP discovery omits credentials on every page and honors a POST-only grant", async () => {
  await checkDiscovery(null);
  await checkDiscovery(null, true);
});

test("public MCP discovery refuses authentication challenges without retrying or following metadata", async () => {
  for (const status of [401, 403]) {
    const targets: string[] = [];
    await assert.rejects(
      listManagedMcpToolNames(url, null, undefined, {
        resolveHost: async () => [{ address: "8.8.8.8", family: 4 }],
        async fetch(target, request) {
          targets.push(String(target));
          assert.equal(new Headers(request?.headers).get("Authorization"), null);
          return new Response(null, {
            status,
            headers: {
              "www-authenticate": 'Bearer resource_metadata="https://other.example/metadata"',
            },
          });
        },
      }),
      { reason: "credentials_rejected" },
    );
    assert.deepEqual(targets, [url]);
  }
});

test("MCP discovery refuses unsafe or missing bearer values before DNS", async () => {
  let attempted = false;
  for (const invalid of ["fixture\r\ntoken", "", undefined]) {
    await assert.rejects(
      // @ts-expect-error An untyped caller must explicitly choose null to omit authentication.
      listManagedMcpToolNames(url, invalid, undefined, {
        async resolveHost() {
          attempted = true;
          return [];
        },
      }),
      { reason: "invalid_response" },
    );
  }
  assert.equal(attempted, false);
});

async function checkEndpointGuards(accessToken: string | null) {
  let attempted = false;
  await assert.rejects(
    listManagedMcpToolNames(url, accessToken, undefined, {
      resolveHost: async () => [
        { address: "8.8.8.8", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      async fetch() {
        attempted = true;
        throw new Error("Unexpected request");
      },
    }),
    { reason: "unavailable" },
  );
  assert.equal(attempted, false);
  const targets: string[] = [];
  await assert.rejects(
    listManagedMcpToolNames(url, accessToken, undefined, {
      resolveHost: async () => [{ address: "8.8.8.8", family: 4 }],
      async fetch(target) {
        assert(target instanceof URL);
        targets.push(target.href);
        return Response.redirect("https://other.example/mcp");
      },
    }),
    { reason: "invalid_response" },
  );
  assert.deepEqual(targets, [url]);
}

test("authenticated and public MCP discovery refuse private DNS answers and redirects", async () => {
  await checkEndpointGuards(token);
  await checkEndpointGuards(null);
});
