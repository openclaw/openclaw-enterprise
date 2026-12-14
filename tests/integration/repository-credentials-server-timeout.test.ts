import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { request as httpsRequest, createServer as createHttpsServer } from "node:https";
import { connect as connectTcp } from "node:net";
import { connect as connectTls } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { within } from "../helpers/wait-for.ts";
import { listen } from "../fixtures/repository-credentials/process.ts";
import { startServiceScope } from "../fixtures/repository-credentials/service-fixture.ts";
import { fixtureRepository } from "../fixtures/repository-credentials/github.ts";
import {
  acceptsPreparedGitToken,
  startPreparedGitFixture,
  startServiceListeners,
} from "../fixtures/repository-credentials/service-resources.ts";

async function fixture(t: TestContext) {
  const { resources, tls, clock, config } = await startServiceScope(t, {
    headerMs: 200,
    stallMs: 2000,
    connectMs: 2000,
    firstHeaderMs: 2000,
    exchangeMs: 5000,
  });
  const upstream = createHttpsServer(tls, (request, response) => {
    if (!acceptsPreparedGitToken(request.headers.authorization)) {
      response.writeHead(401).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/x-git-upload-pack-advertisement" });
    response.end("0000");
  });
  const upstreamOrigin = await listen(resources, upstream);
  let acquisitionStarted = false;
  const { factory, sessionInput } = await startPreparedGitFixture(resources, {
    config,
    clock,
    gitOrigin: upstreamOrigin,
    async beforeUse() {
      // Hold the Worker permit after the authenticated headers have arrived.
      acquisitionStarted = true;
      await delay(config.limits.headerMs * 3);
    },
  });
  const started = await startServiceListeners(resources, {
    config,
    factory,
    clock,
    tls,
    trustedUpstreamOrigins: factory.trustedUpstreamOrigins,
  });
  return {
    resources,
    open: () => started.service.open(sessionInput(60)),
    port: started.listeners.address.port,
    tls,
    acquisitionStarted: () => acquisitionStarted,
  };
}

test(
  "authenticated TLS request outlives the header timeout while acquiring credentials",
  { timeout: 10000 },
  async (t) => {
    const context = await fixture(t);
    const opened = context.open();
    const result = await new Promise((resolve, reject) => {
      const outgoing = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: context.port,
          path: `/${fixtureRepository}.git/info/refs?service=git-upload-pack`,
          ca: context.tls.ca,
          agent: false,
          headers: {
            host: "credentials.example.test",
            authorization: `Basic ${Buffer.from(`gateway-session:${opened.bearer}`).toString("base64")}`,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("error", reject);
          response.once("end", () =>
            resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }),
          );
        },
      );
      const closed = new Promise((done) => outgoing.once("close", done));
      context.resources.after(async () => {
        outgoing.destroy();
        await closed;
      });
      outgoing.once("error", reject);
      outgoing.end();
    }).finally(() =>
      assert.equal(context.acquisitionStarted(), true, "request must reach credential acquisition"),
    );
    assert.deepEqual(result, { status: 200, body: "0000" });
  },
);

for (const handshake of [false, true]) {
  test(
    `TLS listener bounds ${handshake ? "incomplete HTTP headers" : "incomplete TLS handshake"}`,
    { timeout: 10000 },
    async (t) => {
      const context = await fixture(t);
      const socket = handshake
        ? connectTls({
            host: "127.0.0.1",
            port: context.port,
            ca: context.tls.ca,
          })
        : connectTcp({ host: "127.0.0.1", port: context.port });
      const closed = new Promise((done) => socket.once("close", done));
      context.resources.after(async () => {
        socket.destroy();
        await closed;
      });
      socket.on("error", () => {});
      let tcpConnected = false;
      socket.once("connect", () => {
        tcpConnected = true;
      });
      let secureConnected = false;
      let headersWritten = false;
      if (handshake) {
        socket.once("secureConnect", () => {
          secureConnected = true;
          socket.write("GET / HTTP/1.1\r\nHost: credentials.example.test\r\n");
          headersWritten = true;
        });
      }
      await within(closed, "listener failed to close incomplete request", 1_000);
      if (handshake) {
        assert.equal(secureConnected, true, "TLS handshake must complete before the header bound");
        assert.equal(headersWritten, true, "incomplete HTTP headers must reach the TLS socket");
      } else {
        assert.equal(tcpConnected, true, "TCP must connect before the TLS handshake bound");
      }
    },
  );
}
