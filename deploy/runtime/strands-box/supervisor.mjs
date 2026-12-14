import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createTlsServer } from "node:tls";
import { createServer, connect } from "node:net";
import { stockStage } from "./stock-stage.mjs";
import {
  channelId,
  framed,
  relay,
  deliver,
  firstHeader,
  MAX_CHANNELS,
  PROBE_CHANNELS,
  CHUNK,
} from "./transport.mjs";

const HANDSHAKE_TIMEOUT_MS = 5000;
const WORKSPACE_OUTCOME_CHECKS = new Set([
  "workspace-baseline",
  "state-migration",
  "gateway-state-lock",
]);

export async function readWorkspaceOutcome(socketPath) {
  const socket = connect(socketPath);
  socket.setTimeout(3000, () => socket.destroy(new Error("Workspace outcome timed out")));
  let body = "";
  for await (const chunk of socket) {
    body += chunk;
    if (body.length > 1024) {
      throw new Error("Invalid workspace outcome size");
    }
  }
  const outcome = JSON.parse(body);
  if (
    outcome?.state === "failed" &&
    outcome.runtimeFailure?.component === "agent" &&
    WORKSPACE_OUTCOME_CHECKS.has(outcome.runtimeFailure.check) &&
    outcome.runtimeFailure.code === "UNAVAILABLE" &&
    Number.isFinite(Date.parse(outcome.runtimeFailure.checkedAt))
  ) {
    return outcome.runtimeFailure;
  }
  if (outcome?.state !== "ready") {
    throw new Error("Invalid workspace outcome");
  }
  return undefined;
}

function connectionKey(socket) {
  // The raw and TLS sockets expose the same TCP endpoints, including the listener.
  return `${socket.localAddress}/${socket.localPort}/${socket.remoteAddress}/${socket.remotePort}`;
}

function finishReply(socket, response) {
  if (socket.destroyed) {
    return;
  }
  // end() alone leaves the paused readable half alive when the peer withholds FIN.
  const deadline = setTimeout(() => socket.destroy(), 1000);
  deadline.unref();
  socket.once("close", () => clearTimeout(deadline));
  socket.end(response, () => socket.destroy());
}

// The supervisor owns both directions of the bounded relay. The contained
// process supplies bytes; only the prepared manifest selects Gateway routing.
export function serveHarness(manifest, { reader, writer, terminate, tls, probePath, status }) {
  const expectedHash = Buffer.from(manifest.transportHash, "hex");
  if (
    expectedHash.length !== 32 ||
    !Number.isInteger(manifest.port) ||
    manifest.port < 1 ||
    manifest.port > 65535
  ) {
    throw new Error("Invalid prepared transport configuration");
  }
  const stage =
    reader && manifest.stockStaged !== undefined ? stockStage(manifest.stockStaged) : undefined;
  const channels = new Map();
  const accepted = new Set();
  const pending = new Map();
  const probes = new Set();
  let stopping = false;
  function stop() {
    if (stopping) {
      return;
    }
    stopping = true;
    server.close();
    probeServer.close();
    diagnostics.close();
    for (const socket of [...channels.values(), ...accepted]) {
      socket.destroy();
    }
    for (const { socket, cleanup } of [...pending.values()]) {
      cleanup();
      socket.destroy();
    }
    terminate();
  }
  const send =
    reader &&
    writer &&
    framed(
      reader,
      writer,
      (message) => {
        if (message.type === "open") {
          // No host, port, URL, command, or credential chosen by the workload is
          // accepted here. This one route is derived from the exact Agent's setup.
          if (stopping || !manifest.gateway || channels.has(message.id)) {
            throw new Error("Unapproved channel");
          }
          // Both peers may allocate the last slot before receiving the other's
          // open. Refuse that channel without terminating established sessions.
          if (channels.size - probes.size >= MAX_CHANNELS) {
            send({ id: message.id, type: "close" });
            return;
          }
          const socket = connect({ host: manifest.gateway.host, port: manifest.gateway.port });
          socket.setTimeout(30000, () => socket.destroy());
          socket.once("connect", () => {
            socket.setTimeout(0);
            try {
              send({ id: message.id, type: "opened" });
            } catch {
              socket.destroy();
            }
          });
          channels.set(message.id, socket);
          relay(socket, message.id, send, () => channels.delete(message.id));
        } else {
          const socket = channels.get(message.id);
          if (socket) {
            deliver(message, socket);
          }
        }
      },
      stop,
      stage?.consume,
    );
  const route = "/revisions/" + encodeURIComponent(manifest.revisionId) + "/readiness";
  function accept(socket, probe) {
    if (stopping || (!probe && accepted.size >= MAX_CHANNELS + PROBE_CHANNELS)) {
      socket.destroy();
      return;
    }
    accepted.add(socket);
    socket.once("close", () => accepted.delete(socket));
    const reject = (status) =>
      finishReply(socket, `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    firstHeader(socket, (lines, bytes) => {
      if (stopping) {
        socket.destroy();
        return;
      }
      const path = /^GET ([^ ]+) HTTP\/1\.[01]$/u.exec(lines[0])?.[1];
      const diagnostic = !probe && socket.localPort === diagnostics.address()?.port;
      if (
        diagnostic
          ? path !== route
          : !(path === "/" || (probe && path === "/openclaw/runtime/status"))
      ) {
        reject("404 Not Found");
        return;
      }
      const auth = lines.filter((line) => /^authorization:/iu.test(line));
      const token =
        auth.length === 1 ? /^authorization: Bearer ([^\s]+)$/iu.exec(auth[0])?.[1] : undefined;
      const actual = createHash("sha256")
        .update(token ?? "")
        .digest();
      if (!probe && (!token || !timingSafeEqual(actual, expectedHash))) {
        reject("401 Unauthorized");
        return;
      }
      if (!probe && path === route) {
        (stage ? stage.status(status) : status()).then(
          (result) => {
            const body = JSON.stringify(result);
            finishReply(
              socket,
              "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " +
                Buffer.byteLength(body) +
                "\r\n\r\n" +
                body,
            );
          },
          () => reject("503 Service Unavailable"),
        );
        return;
      }
      if (!send || stage?.held) {
        reject("503 Service Unavailable");
        return;
      }
      if (probe ? probes.size >= PROBE_CHANNELS : channels.size - probes.size >= MAX_CHANNELS) {
        socket.destroy();
        return;
      }
      const id = channelId();
      channels.set(id, socket);
      if (probe) {
        probes.add(id);
      }
      relay(socket, id, send, () => {
        channels.delete(id);
        probes.delete(id);
      });
      send({ id, type: probe ? "probe" : "open", path });
      // The inner hop gets its own ephemeral bearer. Only upgrade headers are
      // needed across the private pipe; the external Authorization stays here.
      const forwarded = lines
        .slice(1)
        .filter((line) =>
          /^(?:host|connection|upgrade|sec-websocket-(?:key|version|protocol|extensions)):/iu.test(
            line,
          ),
        );
      const end = bytes.indexOf("\r\n\r\n");
      bytes = Buffer.concat([
        Buffer.from([...forwarded, "", ""].join("\r\n"), "latin1"),
        bytes.subarray(end + 4),
      ]);
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        send({ id, type: "data", data: bytes.subarray(offset, offset + CHUNK).toString("base64") });
      }
      socket.resume();
    });
  }
  const server = createTlsServer(
    { ...tls, minVersion: "TLSv1.2", handshakeTimeout: HANDSHAKE_TIMEOUT_MS },
    (socket) => {
      pending.get(connectionKey(socket))?.cleanup();
      accept(socket, false);
    },
  );
  server.prependListener("connection", (socket) => {
    if (stopping || socket.destroyed) {
      socket.destroy();
      return;
    }
    // Node's handshake timeout is based on socket activity. Bound total time
    // from TCP acceptance even while a peer keeps the TLS record incomplete.
    const key = connectionKey(socket);
    let deadline;
    const cleanup = () => {
      clearTimeout(deadline);
      socket.removeListener("close", cleanup);
      if (pending.get(key)?.socket === socket) {
        pending.delete(key);
      }
    };
    deadline = setTimeout(() => {
      cleanup();
      socket.destroy();
    }, HANDSHAKE_TIMEOUT_MS);
    deadline.unref();
    pending.set(key, { socket, cleanup });
    socket.once("close", cleanup);
  });
  server.on("tlsClientError", (_error, socket) => socket.destroy());
  // Port-level NetworkPolicies keep the worker on its read-only route. Pass
  // those TCP sockets to the same TLS server; localPort survives the TLS wrap.
  const diagnostics = createServer((socket) => {
    if (stopping || socket.destroyed) {
      socket.destroy();
      return;
    }
    server.emit("connection", socket);
  });
  diagnostics.maxConnections = PROBE_CHANNELS;
  diagnostics.on("error", stop);
  diagnostics.listen(manifest.statusPort, "0.0.0.0");
  const probeServer = createServer((socket) => accept(socket, true));
  probeServer.maxConnections = PROBE_CHANNELS;
  probeServer.on("error", stop);
  probeServer.listen(probePath);
  server.maxConnections = MAX_CHANNELS + PROBE_CHANNELS;
  server.on("error", stop);
  server.listen(manifest.port, "0.0.0.0");
  return { server, diagnostics, probeServer, stop };
}
