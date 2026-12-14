import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once, type EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import type { TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { AUDIT_MESSAGE_SCOPE } from "../../apps/controller/src/gateway/audit-message-route.ts";
import { AGENT_AUDIT_MESSAGE_BYTES } from "../../packages/contracts/src/index.ts";
import { selfSigned } from "./certificates.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

type PeerSocket = EventEmitter<{ message: [raw: Buffer] }> & {
  send(frame: string): void;
  terminate(): void;
};

type PeerServer = EventEmitter<{ connection: [socket: PeerSocket, request: IncomingMessage] }> & {
  clients: Set<PeerSocket>;
  close(callback: (error?: Error) => void): void;
};

export interface AuditTranscriptMessageParams {
  readonly sessionKey?: string;
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly maxChars?: number;
}

export type AuditTranscriptMessageHandler = (
  params: AuditTranscriptMessageParams,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export interface StartAuditTranscriptPeerOptions {
  readonly gatewayKey: string;
  readonly sessionId: string;
  readonly sessionKey?: string;
  readonly expectedPath?: string;
  readonly onMessageGet?: AuditTranscriptMessageHandler;
}

/**
 * Mock private Gateway WebSocket peer supplying only `sessions.resolve` and `chat.message.get`.
 * The private Gateway client, TLS CA trust, API, IAM, provenance checks, and content filters all
 * run through production code.
 */
export async function startAuditTranscriptPeer(
  t: TestContext,
  options: StartAuditTranscriptPeerOptions,
) {
  const { gatewayKey, sessionId, expectedPath } = options;
  const sessionKey = options.sessionKey ?? "agent:main:audit-review";
  const material = await selfSigned(await temporaryDirectory(t, "audit-transcript-"), {
    subjectAltName: "IP:127.0.0.1",
  });
  const previousCa = getCACertificates("default");
  setDefaultCACertificates([...previousCa, material.cert]);
  t.after(() => setDefaultCACertificates(previousCa));

  const server = createServer({ key: material.key, cert: material.cert });
  const controllerRequire = createRequire(
    new URL("../../apps/controller/package.json", import.meta.url),
  );
  const { WebSocketServer } = createRequire(controllerRequire.resolve("@openclaw/gateway-client"))(
    "ws",
  ) as {
    WebSocketServer: new (config: { server: typeof server }) => PeerServer;
  };
  const peer = new WebSocketServer({ server });
  const messages = new Map<string, object>();
  const fetched: string[] = [];
  const paths: string[] = [];
  let messageHandler: AuditTranscriptMessageHandler =
    options.onMessageGet ??
    (({ messageId }) => {
      assert.ok(messageId);
      const message = messages.get(messageId);
      assert.ok(message, `Missing mock transcript message ${messageId}`);
      return { ok: true, message };
    });

  peer.on("connection", (socket, request) => {
    assert.equal(request.headers["x-api-key"], gatewayKey);
    if (expectedPath !== undefined) {
      assert.equal(request.url, expectedPath);
    }
    paths.push(request.url ?? "");
    const send = (data: object) => socket.send(JSON.stringify(data));
    socket.on("message", (data) => {
      const { id, method, params } = JSON.parse(data.toString("utf8")) as {
        id: string;
        method: string;
        params?: AuditTranscriptMessageParams;
      };
      const reply = (payload: object) => send({ type: "res", id, ok: true, payload });
      switch (method) {
        case "connect":
          reply({
            type: "hello-ok",
            protocol: 4,
            server: { version: "test", connId: "audit-transcript" },
            features: { methods: ["sessions.resolve", "chat.message.get"], events: [] },
            snapshot: {},
            auth: { role: "operator", scopes: [AUDIT_MESSAGE_SCOPE] },
            policy: { maxPayload: 1048576, maxBufferedBytes: 1048576, tickIntervalMs: 30000 },
          });
          break;
        case "sessions.resolve":
          assert.deepEqual(params, { sessionId });
          reply({ ok: true, key: sessionKey });
          break;
        case "chat.message.get": {
          const messageId = params?.messageId;
          assert.ok(messageId);
          assert.deepEqual(params, {
            sessionKey,
            sessionId,
            messageId,
            maxChars: AGENT_AUDIT_MESSAGE_BYTES + 1,
          });
          fetched.push(messageId);
          void Promise.resolve(messageHandler(params)).then(reply);
          break;
        }
        default:
          assert.fail(`Unexpected Gateway RPC: ${method}`);
      }
    });
    send({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: randomUUID(), ts: Date.now() },
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of peer.clients) {
      socket.terminate();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      peer.close((error) => (error ? reject(error) : resolve())),
    );
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    endpoint: `wss://127.0.0.1:${address.port}`,
    messages,
    fetched,
    paths,
    setMessageHandler(handler: AuditTranscriptMessageHandler) {
      messageHandler = handler;
    },
  };
}
