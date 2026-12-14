import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { listen } from "../../helpers/listen.ts";

interface Peer {
  on(event: "message", receive: (data: Buffer) => void): void;
  on(event: "close", close: () => void): void;
  send(data: string): void;
  terminate(): void;
}

// Forward the handshake and request to the packaged Gateway. Only interfere with
// successful mutation replies, after the Gateway has applied the change.
export async function startCronReplyRelay(
  scope: Pick<TestContext, "after">,
  endpoint: string,
  directory: string,
  changeReply: (job: Record<string, unknown>) => Record<string, unknown> | undefined,
) {
  const server = createServer({
    key: await readFile(join(directory, "key.pem")),
    cert: await readFile(join(directory, "cert.pem")),
  });
  const controller = createRequire(
    new URL("../../../apps/controller/package.json", import.meta.url),
  );
  const { WebSocket, WebSocketServer } = createRequire(
    controller.resolve("@openclaw/gateway-client"),
  )("ws") as {
    WebSocket: new (url: string, options: { headers: Record<string, string> }) => Peer;
    WebSocketServer: new (options: { server: typeof server }) => {
      on(event: "connection", open: (client: Peer, request: IncomingMessage) => void): void;
      close(): void;
    };
  };
  const peers = new WebSocketServer({ server });
  const mutations: string[] = [];
  peers.on("connection", (client, request) => {
    const key = request.headers["x-api-key"];
    assert.ok(typeof key === "string");
    const gateway = new WebSocket(endpoint, { headers: { "x-api-key": key } });
    const pending = new Set<string>();
    client.on("close", () => gateway.terminate());
    gateway.on("close", () => client.terminate());
    client.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "req" && (frame.method === "cron.add" || frame.method === "cron.update")) {
        mutations.push(frame.method);
        pending.add(frame.id);
      }
      gateway.send(data.toString());
    });
    gateway.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      if (frame.type === "res" && pending.delete(frame.id) && frame.ok) {
        frame.payload = changeReply(frame.payload);
        if (frame.payload === undefined) {
          client.terminate();
          return;
        }
        client.send(JSON.stringify(frame));
        return;
      }
      client.send(data.toString());
    });
  });
  const port = await listen(scope, server);
  scope.after(() => peers.close());
  return { endpoint: `wss://127.0.0.1:${port}`, mutations };
}
