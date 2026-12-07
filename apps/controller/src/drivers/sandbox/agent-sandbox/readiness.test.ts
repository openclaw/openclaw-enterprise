import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { AGENT_SANDBOX_READINESS_COMMAND } from "./driver.ts";

test("readiness requires both runtime ready and authenticated Codex initialization", async (t) => {
  const require = createRequire(import.meta.url);
  const providerRequire = createRequire(require.resolve("@kubernetes/client-node"));
  const wsPath = providerRequire.resolve("ws");
  let runtimeReady = false;
  const status = createServer((_request, response) => {
    response.writeHead(runtimeReady ? 200 : 503).end();
  });
  status.listen(0, "127.0.0.1");
  await once(status, "listening");
  t.after(() => status.close());
  const websocket = createServer();
  websocket.listen(0, "127.0.0.1");
  await once(websocket, "listening");
  t.after(() => websocket.close());
  let initialize = true;
  websocket.on("upgrade", (request, peer) => {
    if (request.headers.authorization !== "Bearer synthetic-token") {
      peer.destroy();
      return;
    }
    const key = request.headers["sec-websocket-key"];
    if (typeof key !== "string") {
      peer.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    peer.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buffered = Buffer.alloc(0);
    peer.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < 6 || !(buffered[1]! & 0x80)) {return;}
      let length = buffered[1]! & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffered.length < 8) {return;}
        length = buffered.readUInt16BE(2);
        offset = 4;
      }
      if (length === 127 || buffered.length < offset + 4 + length) {return;}
      const opcode = buffered[0]! & 0x0f;
      const mask = buffered.subarray(offset, offset + 4);
      const payload = Buffer.from(buffered.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index += 1)
        {payload[index] = payload[index]! ^ mask[index % 4]!;}
      buffered = buffered.subarray(offset + 4 + length);
      if (opcode !== 1) {return;}
      const rpc = JSON.parse(payload.toString()) as { id: number; method: string };
      if (initialize && rpc.id === 1 && rpc.method === "initialize") {
        const response = Buffer.from(JSON.stringify({ id: 1, result: { userAgent: "fixture" } }));
        peer.write(Buffer.concat([Buffer.from([0x81, response.length]), response]));
      }
    });
  });
  const statusAddress = status.address();
  const websocketAddress = websocket.address();
  assert.ok(statusAddress && typeof statusAddress !== "string");
  assert.ok(websocketAddress && typeof websocketAddress !== "string");
  const script = AGENT_SANDBOX_READINESS_COMMAND[2]!.replace(
    "port:18791",
    `port:${statusAddress.port}`,
  );
  const run = (token: string) =>
    promisify(execFile)(process.execPath, ["-e", script], {
      timeout: 6000,
      env: {
        ...process.env,
        NODE_PATH: dirname(dirname(wsPath)),
        APP_SERVER_PORT: String(websocketAddress.port),
        APP_SERVER_TOKEN: token,
      },
    });
  await assert.rejects(run("synthetic-token"), { code: 1 });
  runtimeReady = true;
  await assert.rejects(run("wrong-token"), { code: 1 });
  initialize = false;
  await assert.rejects(run("synthetic-token"), { code: 1 });
  initialize = true;
  await run("synthetic-token");
});
