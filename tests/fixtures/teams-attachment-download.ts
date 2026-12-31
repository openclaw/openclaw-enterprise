import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The host mounts this file. Only the selected runtime image runs the SDK check.
export const teamsAttachmentFixture = fileURLToPath(import.meta.url);

if (import.meta.main) {
  test(
    "guarded fetches use the channel proxy only when Compute marks it active",
    verifyChannelProxy,
  );
}

async function guardedFetch(): Promise<{ status: unknown; release: () => Promise<void> }> {
  const runtimeRequire = createRequire("/app/package.json");
  const ssrfModule: unknown = await import(
    pathToFileURL(runtimeRequire.resolve("openclaw/plugin-sdk/ssrf-runtime")).href
  );
  assert.ok(ssrfModule && typeof ssrfModule === "object" && "fetchWithSsrFGuard" in ssrfModule);
  const fetchGuard = ssrfModule.fetchWithSsrFGuard;
  assert.equal(typeof fetchGuard, "function");
  const result: unknown = await Reflect.apply(fetchGuard as () => unknown, undefined, [
    {
      url: "https://graph.microsoft.com/content",
      policy: { hostnameAllowlist: ["graph.microsoft.com"] },
      timeoutMs: 1500,
      // Strict direct transport has no route in the network-disabled container.
      lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
    },
  ]);
  assert.ok(result && typeof result === "object" && "response" in result && "release" in result);
  assert.ok(result.response && typeof result.response === "object");
  assert.equal(typeof result.release, "function");
  return {
    status: "status" in result.response ? result.response.status : undefined,
    release: result.release as () => Promise<void>,
  };
}

// Compute sets OPENCLAW_PROXY_ACTIVE, with HTTPS_PROXY, only on a channel Gateway with an
// installed Envoy binding. The SDK's guarded fetch, which Teams media downloads use, must then
// leave through that proxy, and must not use HTTPS_PROXY without the marker.
async function verifyChannelProxy(t: TestContext) {
  const server = https.createServer(
    {
      key: await readFile("/certificates/key.pem"),
      cert: await readFile("/certificates/cert.pem"),
    },
    (_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("attachment");
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connects: string[] = [];
  const tunnels = new Set<Duplex>();
  const proxy = createServer();
  proxy.on("connect", (request, client, head) => {
    connects.push(String(request.url));
    tunnels.add(client);
    client.once("close", () => tunnels.delete(client));
    const upstream = connect(address.port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
    client.once("close", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const client of tunnels) {
      client.destroy();
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => proxy.close(resolve));
  });
  const proxyAddress = proxy.address();
  assert.ok(proxyAddress && typeof proxyAddress !== "string");
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyAddress.port}`;
  process.env.NO_PROXY = "";
  delete process.env.OPENCLAW_PROXY_ACTIVE;

  await assert.rejects(guardedFetch(), { name: "TypeError", message: /fetch failed/ });
  assert.deepEqual(connects, [], "HTTPS_PROXY alone must not change strict native transport");

  process.env.OPENCLAW_PROXY_ACTIVE = "1";
  const download = await guardedFetch();
  try {
    assert.equal(download.status, 200);
  } finally {
    await download.release();
  }
  assert.deepEqual(connects, ["graph.microsoft.com:443"]);
}
