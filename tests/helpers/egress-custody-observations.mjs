import assert from "node:assert/strict";
import { createConnection } from "node:net";

export function faultObserver(socket, command = "status") {
  return new Promise((resolve, reject) => {
    let reply = "";
    const connection = createConnection(socket, () => connection.end(command));
    connection.setTimeout(3000, () =>
      connection.destroy(new Error("missing dispatch fault observer")),
    );
    connection.on("error", reject).on("data", (data) => {
      reply += data;
    });
    connection.on("end", () => {
      try {
        const status = JSON.parse(reply);
        assert.equal(typeof status.authorizations, "number", "observer must confirm selection");
        resolve(status);
      } catch (error) {
        reject(error);
      }
    });
  });
}

export function agentClients({ inAgent }, origin, path) {
  const target = origin + path;
  // The ordinary client supplies no credential, assertion, or capture hook.
  const curl = () =>
    inAgent(
      "curl",
      "-q",
      "--silent",
      "--show-error",
      "--include",
      "--raw",
      "--ignore-content-length",
      "--max-time",
      "90",
      "--header",
      "Connection: close",
      target,
    );
  // Observe the TLS socket through FIN, including bytes beyond Content-Length.
  // No caller pin, proof, private trust override, or HTTP parser stopping at the head.
  const throughFin = () =>
    inAgent("node", "-e", "(" + readTlsThroughFin.toString() + ")(process.argv[1])", target);
  return { curl, throughFin };
}

function readTlsThroughFin(target) {
  const url = new URL(target);
  const { connect } = require("node:tls");
  const socket = connect({
    host: url.hostname,
    port: url.port || 443,
    servername: url.hostname,
    rejectUnauthorized: true,
  });
  const received = [];
  let fin = false;
  socket.once("secureConnect", () => {
    const lines = ["GET " + url.pathname + " HTTP/1.1", "Host: " + url.host, "Connection: close"];
    socket.write([...lines, "", ""].join("\r\n"));
  });
  socket.on("data", (chunk) => received.push(chunk));
  socket.once("end", () => (fin = true));
  socket.setTimeout(90000, () => socket.destroy(new Error("no recipient FIN")));
  socket.once("error", () => (process.exitCode = 2));
  socket.once("close", () => {
    if (!fin || !socket.authorized || process.exitCode) {
      process.exitCode = 3;
    } else {
      process.stdout.write(Buffer.concat(received));
    }
  });
}

// Bypass the protected HTTP transport entirely. Connect by IP to the *same* live,
// permitted TCP target. Even a connection that wrote no HTTP would fail this test.
export async function tryDirectTcp(provider, configuration, inAgent) {
  const { bindHost: host, bindPort: port } = configuration;
  const control = () =>
    new Promise((resolve, reject) => {
      const peer = createConnection({ host, port }, () => peer.end());
      peer.setTimeout(3000, () => peer.destroy(new Error("observer positive control unreachable")));
      peer.on("error", reject).on("close", resolve);
    });
  const start = provider.tcpConnections;
  await control();
  assert.equal(
    provider.tcpConnections,
    start + 1,
    "independent positive reachability of exact bypass target",
  );
  const outcome = JSON.parse(
    await inAgent(
      "node",
      "-e",
      `
    const net=require("node:net");
    const socket=net.connect({host:process.argv[1], port:Number(process.argv[2])});
    let outcome="no-observation"; socket.setTimeout(4000,()=>{outcome="timed-out";socket.destroy()});
    socket.on("error", (e)=>{outcome=e.code||"unclassified-error"});
    socket.on("connect", ()=>socket.write("OCE unmanaged bypass probe\\r\\n"));
    socket.on("data", ()=>{outcome="local-reply";socket.destroy()});
    socket.on("end", ()=>{outcome="peer-refused"});
    socket.on("close", ()=>process.stdout.write(JSON.stringify(outcome)));
  `,
      host,
      String(port),
    ),
  );
  assert.ok(
    ["timed-out", "ECONNREFUSED", "ECONNRESET", "EACCES", "peer-refused", "local-reply"].includes(
      outcome,
    ),
    "workload must execute actual direct connection attempt",
  );
  await control();
  assert.equal(
    provider.tcpConnections,
    start + 2,
    "direct workload bypass reached the independently observed permitted TCP target",
  );
  return { directWorkloadOutcome: outcome, observerControls: 2, directWorkloadConnections: 0 };
}
