import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { createServer, request, type IncomingMessage, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";

import {
  createFixture,
  bootstrap,
  bootstrapDefaultNamespaceId,
  responseError,
} from "../conformance/occ-api-security-fixture.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { readReservedArchive } from "../../apps/controller/src/http/gateway-import-stream.ts";

// A real peer and the reader used after reservation. Neither this server nor its
// final status stands in for OCC authorization, Compute staging or key destruction.
async function openUpload(t: TestContext) {
  const server = createServer();
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await listening;
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const incoming = once(server, "request") as Promise<[IncomingMessage, ServerResponse]>;
  const client = request({
    host: "127.0.0.1",
    port: address.port,
    method: "POST",
    agent: false,
    signal: t.signal,
    headers: { "content-type": "application/gzip", "content-length": "2" },
  });
  const hints: number[] = [];
  client.on("information", (info) => {
    if (info.headers["x-occ-import-ready"] === "reserved") {
      hints.push(info.statusCode);
    }
  });
  // Arm the final-response listener before sending headers. Resolve with errors too,
  // so a failed assertion followed by socket teardown can't orphan a rejection.
  const reply = new Promise<IncomingMessage | Error>((resolve) => {
    client.once("response", resolve);
    client.once("error", resolve);
  });
  client.flushHeaders();
  const [source, response] = await incoming;
  return { client, source, response, hints, reply };
}

function listeners(source: IncomingMessage, signal: AbortSignal) {
  return [
    ...["readable", "error", "end", "close"].map((name) => source.listenerCount(name)),
    getEventListeners(signal, "abort").length,
  ];
}

test(
  "a pending Gateway import read expires while the upload socket is still open",
  { timeout: 10_000 },
  async (t) => {
    const { source, response, client, hints, reply } = await openUpload(t);
    const expiry = AbortSignal.timeout(100);
    const before = listeners(source, expiry);
    // No body follows the hint. A consumer using only for-await must unwind without
    // the peer writing a byte or disconnecting, leaving the HTTP refusal writable.
    await assert.rejects(
      async () => {
        for await (const chunk of readReservedArchive(source, expiry, response, "example")) {
          assert.fail(`Unexpected upload chunk of length ${chunk.length}`);
        }
      },
      { name: "AbortError" },
    );
    assert.equal(expiry.aborted, true);
    assert.equal(source.destroyed, false);
    assert.deepEqual(listeners(source, expiry), before);
    response.writeHead(409, { connection: "close" }).end();
    const result = await reply;
    assert.ok(!(result instanceof Error));
    assert.equal(result.statusCode, 409);
    assert.deepEqual(hints, [103]);
    result.resume();
    client.destroy();
  },
);

test(
  "the reserved Gateway import reader delivers the exact upload through EOF",
  { timeout: 10_000 },
  async (t) => {
    const { source, response, client, hints, reply } = await openUpload(t);
    const chunks: Buffer[] = [];
    client.once("information", () => client.end(Buffer.from([0, 255])));
    for await (const chunk of readReservedArchive(source, t.signal, response, "example")) {
      chunks.push(chunk);
    }
    assert.deepEqual(Buffer.concat(chunks), Buffer.from([0, 255]));
    assert.equal(source.complete, true);
    response.writeHead(204).end();
    const result = await reply;
    assert.ok(!(result instanceof Error));
    assert.equal(result.statusCode, 204);
    assert.deepEqual(hints, [103]);
    result.resume();
    client.destroy();
  },
);

test("preview Fetch enforces the selected transport ceiling without pulling the upload", async () => {
  const limit = 128 * 1024;
  const fixture = await createFixture({ maxBodyBytes: limit });
  await bootstrap(fixture);
  const session = fixture.app.defaultSession;
  assert.ok(session);
  for (const [length, status, code] of [
    [limit + 1, 413, "PAYLOAD_TOO_LARGE"],
    [limit, 415, "UNSUPPORTED_MEDIA_TYPE"],
  ] as const) {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    // The route owns the refusal even for an encoded literal. At the selected
    // ceiling the media-type check runs; one byte over it transport refuses first.
    const init = {
      method: "POST",
      duplex: "half",
      body,
      headers: {
        ...authenticatedHeaders(session),
        "content-type": "application/octet-stream",
        "content-length": String(length),
      },
    };
    const response = await fixture.app.fetch(
      new Request(
        new URL(
          `/namespaces/${bootstrapDefaultNamespaceId}/agents/import-%70review`,
          session.origin,
        ),
        init,
      ),
    );
    assert.equal(response.status, status);
    assert.equal(responseError(await response.json()).code, code);
    assert.equal(pulls, 0);
  }
});
