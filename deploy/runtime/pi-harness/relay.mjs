// Gateway side of Dedicated Pi. The acpx plugin starts this file as its `pi` agent
// command and speaks ACP on its stdio. The relay carries those bytes unchanged to the
// Pi listener in the Agent's Harness Pod over the Dedicated Harness WebSocket, and
// presents the same per-Agent capability token that the Dedicated Codex Gateway does.
// TODO(dedicated-pi-node-launch): Remove this relay when acpx can start an ACP agent
// on the paired workspace node (nodes.openDuplex), as Codex starts its worker app-server.
import WebSocket, { createWebSocketStream } from "ws";

function fail(message) {
  process.stderr.write(`Pi relay: ${message}\n`);
  process.exit(1);
}

const url = process.env.APP_SERVER_URL ?? "";
const token = process.env.APP_SERVER_TOKEN ?? "";
if (!/^wss?:\/\//u.test(url)) {
  fail("APP_SERVER_URL must be a ws:// or wss:// URL.");
}
if (token.length === 0) {
  fail("APP_SERVER_TOKEN is missing.");
}

const socket = new WebSocket(url, {
  headers: { Authorization: `Bearer ${token}` },
  handshakeTimeout: 10_000,
  perMessageDeflate: false,
});
socket.on("unexpected-response", (_request, response) => {
  fail(`the Pi listener refused the connection (HTTP ${response.statusCode}).`);
});
socket.on("error", (error) => fail(error.message));
// A replaced Harness Pod can vanish without closing the connection. Exit when the listener
// stops answering pings, so acpx starts a new relay for the next request.
let answered = true;
socket.on("pong", () => {
  answered = true;
});
socket.once("open", () => {
  setInterval(() => {
    if (!answered) {
      fail("the Pi listener stopped answering.");
    }
    answered = false;
    socket.ping();
  }, 10_000);
  const stream = createWebSocketStream(socket);
  stream.on("error", (error) => fail(error.message));
  process.stdin.pipe(stream);
  stream.pipe(process.stdout);
  stream.on("close", () => process.exit(0));
});
