import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { createServer as createTcpServer, connect, type Server, Socket } from "node:net";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID, createHash, createHmac } from "node:crypto";
import {
  framed,
  openGatewayChannel,
  pipePolicyChannel,
  relay,
  deliver,
  CHUNK,
  MAX_BUFFER,
  MAX_FRAME,
  MAX_CHANNELS,
  PROBE_CHANNELS,
} from "../../deploy/runtime/strands-box/transport.mjs";
import { connect as tlsConnect } from "node:tls";
import { bindReservedPortInProcess, reservePort } from "../helpers/available-port.ts";
import { writeCommand } from "../helpers/fake-commands.ts";
import { socketDirectory } from "../helpers/socket-directory.ts";
import { requireStockVersion } from "../../deploy/runtime/strands-box/stock-guard.mjs";
import { harnessTlsFixture } from "../helpers/harness-tls.ts";
import {
  acceptStockControl,
  connectStockControl,
  pipeStockBox,
} from "../../deploy/runtime/strands-box/stock-launch-transport.mjs";
import { holdStockCredentials } from "../../deploy/runtime/strands-box/stock-stage.mjs";
import { nativeStatus } from "../../deploy/runtime/strands-box/status.mjs";
import {
  readWorkspaceOutcome,
  serveHarness,
} from "../../deploy/runtime/strands-box/supervisor.mjs";

type Frame =
  | { id: string; type: "open" | "opened" | "probe" | "close" | "abort" }
  | { id: string; type: "data"; data: string };

function assertFrame(value: unknown): asserts value is Frame {
  assert.ok(value !== null && typeof value === "object");
  assert.ok("id" in value && typeof value.id === "string");
  assert.ok("type" in value);
  if (value.type === "data") {
    assert.ok("data" in value && typeof value.data === "string");
  } else {
    assert.ok(
      value.type === "open" ||
        value.type === "opened" ||
        value.type === "probe" ||
        value.type === "close" ||
        value.type === "abort",
    );
  }
}

function parseFrame(line: string): Frame {
  const value: unknown = JSON.parse(line);
  assertFrame(value);
  return value;
}

function tcpPort(server: Pick<Server, "address">): number {
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address.port;
}

async function testSocketPath(t: TestContext, name: string) {
  return join(await socketDirectory(t, "box-", { longest: name }), name);
}

async function controlPair(
  t: TestContext,
  tls: Awaited<ReturnType<typeof harnessTlsFixture>>,
  name: string,
) {
  const path = await testSocketPath(t, name);
  const [listener, launcher] = await Promise.all([
    acceptStockControl(tls.cert, path, tls.certPath),
    connectStockControl(path),
  ]);
  t.after(() => {
    listener.destroy();
    launcher.destroy();
  });
  return { listener, launcher };
}

async function supervisor(
  t: TestContext,
  options?: {
    staged?: {
      tls: Awaited<ReturnType<typeof harnessTlsFixture>>;
      control: Socket;
      target: { configurationId: string; sourceId: string };
    };
    heldStatus?: (probePath: string) => Promise<unknown>;
  },
) {
  const staged = options?.staged;
  const heldStatus = options?.heldStatus;
  const tls = staged?.tls ?? (await harnessTlsFixture(t));
  const probePath = await testSocketPath(t, "probe.sock");
  const reader = new PassThrough();
  const writer = new PassThrough();
  const token: string = randomUUID();
  const frames: Frame[] = [];
  writer.on("data", (data: unknown) => {
    assert.ok(Buffer.isBuffer(data));
    frames.push(...data.toString().trim().split("\n").map(parseFrame));
  });
  let acceptGateway = (socket: Socket) => {
    socket.destroy();
  };
  const gateway = createTcpServer((socket) => {
    gateway.connections++;
    acceptGateway(socket);
  });
  gateway.connections = 0;
  t.after(() => {
    reader.destroy();
    writer.destroy();
    gateway.close();
  });
  await once(gateway.listen(0, "127.0.0.1"), "listening");

  // Hold the manifest port on the supervisor's bind address until its TLS listener is up.
  const reservation = await reservePort({ host: "0.0.0.0" });
  t.after(reservation.release);
  await bindReservedPortInProcess(reservation);
  const { port } = reservation;
  const serving = serveHarness(
    {
      port,
      statusPort: 0,
      revisionId: "test-revision",
      transportHash: createHash("sha256").update(token).digest("hex"),
      ...(staged
        ? { stockTransport: true, stockStaged: staged.target }
        : { gateway: { host: "127.0.0.1", port: tcpPort(gateway) } }),
    },
    {
      reader: heldStatus ? undefined : (staged?.control ?? reader),
      writer: heldStatus ? undefined : (staged?.control ?? writer),
      tls,
      probePath,
      status: heldStatus ? () => heldStatus(probePath) : async () => ({ state: "starting" }),
      terminate() {},
    },
  );
  t.after(() => serving.stop());
  await Promise.all([
    once(serving.server, "listening"),
    once(serving.diagnostics, "listening"),
    once(serving.probeServer, "listening"),
  ]);
  await reservation.release();
  async function client(local = false) {
    const accepted = once(
      local ? serving.probeServer : serving.server,
      local ? "connection" : "secureConnection",
    );
    const tlsOptions = {
      port,
      host: "127.0.0.1",
      servername: "localhost",
      ca: tls.caBundle,
      allowHalfOpen: true,
    };
    const socket = local ? connect(probePath) : tlsConnect(tlsOptions);
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    await accepted;
    return socket;
  }
  async function diagnostic(
    path = "/revisions/test-revision/readiness",
    { listener = serving.diagnostics, bearer = token, allowHalfOpen = false } = {},
  ) {
    const tlsOptions = {
      host: "127.0.0.1",
      port: tcpPort(listener),
      servername: "localhost",
      ca: tls.caBundle,
      allowHalfOpen,
    };
    const socket = tlsConnect(tlsOptions);
    t.after(() => socket.destroy());
    const ended = once(socket, "end");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: unknown) => {
      assert.ok(Buffer.isBuffer(chunk));
      chunks.push(chunk);
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\nAuthorization: Bearer ${bearer}\r\nConnection: upgrade\r\nUpgrade: websocket\r\n\r\n`,
    );
    await ended;
    return Buffer.concat(chunks).toString();
  }
  async function pendingHandshake(listener: Server) {
    const accepted = once(listener, "connection");
    const socket = connect({ host: "127.0.0.1", port: tcpPort(listener) });
    socket.on("error", () => {});
    t.after(() => socket.destroy());
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await accepted;
    return { socket, closed };
  }
  return {
    ...serving,
    onGateway(accept: (socket: Socket) => void) {
      acceptGateway = accept;
    },
    client,
    diagnostic,
    pendingHandshake,
    token,
    reader,
    writer,
    frames,
    gateway,
    tls,
  };
}

test(
  "Strands rejected half-open clients release listener capacity without Harness I/O",
  { timeout: 15000 },
  async (t) => {
    const harness = await supervisor(t);
    for (const path of ["/", "/unknown"]) {
      for (let i = 0; i < MAX_CHANNELS; i++) {
        const client = await harness.client();
        const ended = once(client, "end");
        let response = "";
        client.on("data", (data) => (response += data));
        client.write(`GET ${path} HTTP/1.1\r\nAuthorization: Bearer invalid\r\n\r\n`);
        await ended; // Deliberately leave the client's write half open.
        assert.match(response, path === "/" ? /401 Unauthorized/u : /404 Not Found/u);
      }
    }
    assert.deepEqual([...harness.frames], [], "rejection must precede contained Harness I/O");
    const client = await harness.client();
    client.write(`GET / HTTP/1.1\r\nAuthorization: Bearer ${harness.token}\r\n\r\n`);
    for (let i = 0; harness.frames.length < 2 && i < 100; i++) {
      await delay(10);
    }
    assert.equal(harness.frames[0]?.type, "open");
    assert.equal(harness.frames[1]?.type, "data");
    assert.equal(
      Buffer.from(harness.frames[1].data, "base64").toString().includes(harness.token),
      false,
    );
  },
);

test(
  "the worker port allows readiness but refuses native upgrades with the same valid bearer",
  { timeout: 5000 },
  async (t) => {
    const { diagnostic, frames } = await supervisor(t);
    // Leave each client's write half open past the listener's capacity.
    for (let i = 0; i <= PROBE_CHANNELS; i++) {
      assert.match(await diagnostic(undefined, { allowHalfOpen: true }), /200 OK[\s\S]*starting/u);
    }
    assert.match(await diagnostic("/"), /404 Not Found/u);
    assert.equal(frames.length, 0);
  },
);

test(
  "Strands TLS listeners reclaim stalled handshakes at capacity while preserving an authenticated channel",
  { timeout: 9000 },
  async (t) => {
    const harness = await supervisor(t);
    const client = await harness.client();
    client.write(`GET / HTTP/1.1\r\nAuthorization: Bearer ${harness.token}\r\n\r\n`);
    for (let i = 0; harness.frames.length < 2 && i < 100; i++) {
      await delay(10);
    }
    const channel = harness.frames[0];
    assert.equal(channel?.type, "open");
    assert.equal(harness.frames[1]?.type, "data");

    const closures: Promise<void>[] = [];
    for (const [listener, capacity] of [
      [harness.server, MAX_CHANNELS + PROBE_CHANNELS - 1],
      [harness.diagnostics, PROBE_CHANNELS],
    ] as const) {
      for (let i = 0; i < capacity; i++) {
        const { socket, closed } = await harness.pendingHandshake(listener);
        closures.push(closed);
        if (i === 0) {
          // Start a TLS record and keep its body incomplete while sending bytes.
          socket.write(Buffer.from([0x16, 0x03, 0x03, 0x10, 0x00]));
          const trickle = setInterval(() => socket.write(Buffer.alloc(1)), 100);
          socket.once("close", () => clearInterval(trickle));
        }
      }
    }
    // Wait past the handshake deadline even if a stalled peer closes early.
    await Promise.all([...closures, delay(5100, undefined, { signal: t.signal })]);
    const reply = "channel survives the handshake deadline";
    harness.reader.write(
      JSON.stringify({
        id: channel.id,
        type: "data",
        data: Buffer.from(reply).toString("base64"),
      }) + "\n",
    );
    let received = "";
    for await (const chunk of client.iterator({ destroyOnReturn: false })) {
      assert.ok(Buffer.isBuffer(chunk));
      received += chunk.toString();
      if (received.length >= reply.length) {
        break;
      }
    }
    assert.equal(received, reply);

    assert.match(await harness.diagnostic(), /200 OK[\s\S]*starting/u);
  },
);

test(
  "Strands shutdown closes pending TLS handshakes on both listeners",
  { timeout: 3000 },
  async (t) => {
    const harness = await supervisor(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const accepted = once(harness.server, "connection");
    const native = await harness.pendingHandshake(harness.server);
    const [raw]: unknown[] = await accepted;
    assert.ok(raw instanceof Socket);
    const diagnostic = await harness.pendingHandshake(harness.diagnostics);
    const listeners = raw.listenerCount("close");
    const destroy = t.mock.method(raw, "destroy");

    // Stop must cancel the pending deadline before the asynchronous close event.
    harness.stop();
    assert.equal(raw.listenerCount("close"), listeners - 1);
    assert.equal(destroy.mock.callCount(), 1);
    t.mock.timers.tick(5000);
    assert.equal(destroy.mock.callCount(), 1);
    await Promise.all([native.closed, diagnostic.closed]);
  },
);

test(
  "Strands shutdown closes clients still reading headers and refuses queued Gateway opens",
  { timeout: 5000 },
  async (t) => {
    const harness = await supervisor(t);
    const client = await harness.client();
    const closed = new Promise((resolve) => client.once("close", resolve));
    const terminated = new Promise((resolve) => {
      client.once("end", resolve);
      client.once("close", resolve);
    });
    client.write("GET / HTTP/1.1\r\n");
    harness.stop();
    // A valid frame may already be queued when the supervisor receives SIGTERM.
    harness.reader.write(JSON.stringify({ id: randomUUID(), type: "open" }) + "\n");
    client.resume();
    await terminated; // The server must close before the client supplies FIN.
    client.end();
    await closed;
    await delay(50);
    assert.equal(harness.gateway.connections, 0, "no Gateway connect after shutdown");
  },
);

async function tcpPair(t: TestContext) {
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const accepted = new Promise<Socket>((resolve) => server.once("connection", resolve));
  const client = connect({ host: "127.0.0.1", port: tcpPort(server) });
  client.on("error", () => {}); // A bounded peer may deliberately reset it.
  const socket = await accepted;
  t.after(() => {
    socket.destroy();
    client.destroy();
    server.close();
  });
  return { client, socket };
}

test(
  "Strands supervisor refuses a racing channel without disconnecting admitted clients",
  { timeout: 10000 },
  async (t) => {
    const harness = await supervisor(t);
    const clients = [];
    for (let i = 0; i < MAX_CHANNELS; i++) {
      const client = await harness.client();
      clients.push(client);
      client.write(`GET / HTTP/1.1\r\nAuthorization: Bearer ${harness.token}\r\n\r\n`);
    }
    for (
      let i = 0;
      harness.frames.filter((frame) => frame.type === "open").length < MAX_CHANNELS && i < 100;
      i++
    ) {
      await delay(10);
    }
    const admitted = harness.frames.filter((frame) => frame.type === "open");
    assert.equal(admitted.length, MAX_CHANNELS);
    // The peer can have allocated its final slot before seeing our last open.
    const racing = randomUUID();
    harness.reader.write(JSON.stringify({ id: racing, type: "open" }) + "\n");
    assert.deepEqual(harness.frames.at(-1), { id: racing, type: "close" });
    assert.ok(harness.server.listening);
    assert.equal(harness.gateway.connections, 0);
    const firstClient = clients[0];
    const firstAdmitted = admitted[0];
    assert.ok(firstClient);
    assert.ok(firstAdmitted);
    const received: Promise<unknown[]> = once(firstClient, "data");
    harness.reader.write(
      JSON.stringify({
        id: firstAdmitted.id,
        type: "data",
        data: Buffer.from("still connected").toString("base64"),
      }) + "\n",
    );
    const [chunk] = await received;
    assert.ok(Buffer.isBuffer(chunk));
    assert.equal(chunk.toString(), "still connected");
    // Duplicate live IDs remain protocol corruption, even when the table is full.
    harness.reader.write(JSON.stringify({ id: firstAdmitted.id, type: "open" }) + "\n");
    assert.equal(harness.server.listening, false);
  },
);

test(
  "Strands contained receiver refuses capacity overflow and retains native connections",
  { timeout: 10000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "strands-channel-test-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const sockets: Socket[] = [];
    const native = createTcpServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => {});
      socket.pipe(socket);
    });
    await new Promise<void>((resolve) => native.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
      native.close();
    });
    const manifest = join(directory, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        port: tcpPort(native),
        // A non-Node lifetime fixture does not load the image-only proxy preload.
        command: ["/bin/sleep", "60"],
        environment: {},
        workspace: directory,
      }),
    );
    const inner = spawn(
      process.execPath,
      [new URL("../../deploy/runtime/strands-box/inner.mjs", import.meta.url).pathname, manifest],
      {
        // The proxy route is not used by these native incoming channels.
        env: { ...process.env, HTTPS_PROXY: "http://127.0.0.1:9" },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    t.after(async () => {
      if (inner.exitCode === null) {
        const ended = once(inner, "exit");
        inner.kill("SIGTERM");
        await ended;
      }
    });
    const frames: Frame[] = [];
    const output = new PassThrough();
    output.resume();
    framed(
      inner.stdout,
      output,
      (frame: unknown) => {
        assertFrame(frame);
        frames.push(frame);
      },
      () => {},
    );
    const send = (frame: Frame) => inner.stdin.write(JSON.stringify(frame) + "\n");
    const ids = Array.from({ length: MAX_CHANNELS }, () => randomUUID());
    for (const id of ids) {
      send({ id, type: "open" });
    }
    for (let i = 0; sockets.length < MAX_CHANNELS && i < 100; i++) {
      await delay(10);
    }
    assert.equal(sockets.length, MAX_CHANNELS);
    const racing = randomUUID();
    send({ id: racing, type: "open" });
    const firstId = ids[0];
    assert.ok(firstId);
    send({
      id: firstId,
      type: "data",
      data: Buffer.from("native survives").toString("base64"),
    });
    const echoed = () =>
      Buffer.concat(
        frames
          .filter(
            (frame): frame is Extract<Frame, { type: "data" }> =>
              frame.id === firstId && frame.type === "data",
          )
          .map((frame) => Buffer.from(frame.data, "base64")),
      ).toString();
    for (
      let i = 0;
      i < 100 &&
      (!echoed().includes("native survives") ||
        !frames.some((frame) => frame.id === racing && frame.type === "close"));
      i++
    ) {
      await delay(10);
    }
    assert.ok(frames.some((frame) => frame.id === racing && frame.type === "close"));
    assert.match(
      echoed(),
      /^GET \/ HTTP\/1\.1\r\nAuthorization: Bearer [0-9a-f]{64}\r\nnative survives$/u,
    );
    assert.equal(inner.exitCode, null);
    assert.equal(sockets.length, MAX_CHANNELS);
  },
);

test(
  "Strands slow downstream closes only its channel and retains the shared transport",
  { timeout: 15000 },
  async (t) => {
    const { socket } = await tcpPair(t); // Client deliberately never reads.
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    t.after(() => {
      input.destroy();
      output.destroy();
    });
    const slow = randomUUID();
    const healthy = randomUUID();
    let failures = 0;
    let healthyFrames = 0;
    framed(
      input,
      output,
      (message: unknown) => {
        assertFrame(message);
        if (message.id === slow && !socket.destroyed) {
          deliver(message, socket);
        }
        if (message.id === healthy) {
          healthyFrames++;
        }
      },
      () => failures++,
    );
    const chunk = Buffer.alloc(CHUNK, 7).toString("base64");
    for (let i = 0; i < 1024 && !socket.destroyed; i++) {
      input.write(JSON.stringify({ id: slow, type: "data", data: chunk }) + "\n");
    }
    input.write(JSON.stringify({ id: healthy, type: "close" }) + "\n");
    assert.ok(socket.destroyed, "a stalled channel must not retain unbounded data");
    assert.ok(socket.writableLength <= MAX_BUFFER);
    assert.equal(failures, 0, "one slow client must not stop the revision transport");
    assert.equal(healthyFrames, 1);
  },
);

test(
  "Strands large stream pauses for shared pipe pressure without truncation",
  { timeout: 15000 },
  async (t) => {
    const { client, socket } = await tcpPair(t);
    const pipe = new PassThrough({ highWaterMark: 64 * 1024 });
    const unused = new PassThrough();
    t.after(() => {
      pipe.destroy();
      unused.destroy();
    });
    const id = randomUUID();
    const payload = Buffer.alloc(8 * 1024 * 1024, 0x5a);
    const hash = createHash("sha256");
    let bytes = 0;
    let failures = 0;
    const send = framed(
      unused,
      pipe,
      () => {},
      () => failures++,
    );
    relay(socket, id, send, () => {});
    client.write(payload);
    // Let a real TCP sender encounter a temporarily blocked IPC reader.
    await delay(100);
    assert.ok(!socket.destroyed, "temporary shared-pipe pressure must pause the source");
    assert.ok(pipe.writableLength <= MAX_BUFFER);
    const sink = new PassThrough();
    t.after(() => sink.destroy());
    await new Promise<void>((resolve, reject) => {
      framed(
        pipe,
        sink,
        (message: unknown) => {
          assertFrame(message);
          if (message.type !== "data") {
            return;
          }
          const data = Buffer.from(message.data, "base64");
          hash.update(data);
          bytes += data.length;
          if (bytes === payload.length) {
            resolve();
          }
        },
        () => reject(new Error("shared transport failed")),
      );
    });
    assert.equal(bytes, payload.length);
    assert.equal(hash.digest("hex"), createHash("sha256").update(payload).digest("hex"));
    assert.equal(failures, 0);
  },
);

test("Strands malformed or oversized IPC fails closed exactly once", async () => {
  for (const frame of [
    "not-json\n",
    JSON.stringify({
      id: randomUUID(),
      type: "execute",
      command: "unapproved",
    }) + "\n",
    "x".repeat(MAX_FRAME + 1),
  ]) {
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    let failures = 0;
    let accepted = 0;
    const send = framed(
      input,
      output,
      () => accepted++,
      () => failures++,
    );
    input.write(frame);
    input.end(JSON.stringify({ id: randomUUID(), type: "open" }) + "\n");
    input.destroy();
    output.destroy();
    await delay(0);
    assert.equal(failures, 1);
    assert.equal(accepted, 0);
    assert.throws(() => send({ id: randomUUID(), type: "open" }), /Transport stopped/u);
  }
});

test(
  "Strands disconnected channel releases its pending drain and a fresh channel works",
  { timeout: 15000 },
  async (t) => {
    const pipe = new PassThrough({ highWaterMark: 1024 });
    const unused = new PassThrough();
    t.after(() => {
      pipe.destroy();
      unused.destroy();
    });
    let failures = 0;
    const send = framed(
      unused,
      pipe,
      () => {},
      () => failures++,
    );
    const first = await tcpPair(t);
    let closed = 0;
    relay(first.socket, randomUUID(), send, () => closed++);
    first.client.write(Buffer.alloc(CHUNK, 1));
    await delay(30);
    assert.ok(first.socket.isPaused());
    const done = once(first.socket, "close");
    first.socket.destroy();
    await done;
    pipe.resume();
    await delay(30);
    assert.equal(closed, 1);
    assert.equal(failures, 0);
    const second = await tcpPair(t);
    const id = randomUUID();
    const marker = Buffer.from("new authenticated connection survives prior disconnect");
    const received = new Promise<Buffer>((resolve) =>
      pipe.on("data", (frame: unknown) => {
        assert.ok(Buffer.isBuffer(frame));
        for (const line of frame.toString().trim().split("\n")) {
          const message = parseFrame(line);
          if (message.id === id && message.type === "data") {
            resolve(Buffer.from(message.data, "base64"));
          }
        }
      }),
    );
    relay(second.socket, id, send, () => closed++);
    second.client.write(marker);
    assert.deepEqual(await received, marker);
    assert.equal(failures, 0);
  },
);

test("Strands preserves promisified execFile results and routing with a reduced environment", async () => {
  const preload = new URL("../../deploy/runtime/strands-box/proxy-preload.mjs", import.meta.url);
  const script = `
    import assert from "node:assert/strict";
    import { execFile } from "node:child_process";
    import { promisify } from "node:util";
    const run = promisify(execFile);
    const print = 'printf "%s" "$HTTPS_PROXY"; printf diagnostic >&2';
    const pending = run("/bin/sh", ["-c", print], { env: {} });
    const result = await pending;
    assert.deepEqual(result, { stdout: process.env.HTTPS_PROXY, stderr: "diagnostic" });
    assert.equal(typeof pending.child.pid, "number");
    for (const args of [[{ env: {} }], [undefined, { env: {} }]]) {
      const { stdout } = await run("/usr/bin/env", ...args);
      assert.ok(stdout.split("\\n").includes("HTTPS_PROXY=" + process.env.HTTPS_PROXY));
      assert.ok(!stdout.includes("UNRELATED_PARENT_VALUE="));
    }
    await assert.rejects(run("/bin/sh", ["-c", print + "; exit 7"], { env: {} }), (error) => {
      assert.equal(error.code, 7);
      assert.equal(error.stdout, process.env.HTTPS_PROXY);
      assert.equal(error.stderr, "diagnostic");
      return true;
    });
  `;
  await promisify(execFile)(
    process.execPath,
    ["--jitless", "--import", preload.href, "--input-type=module", "-e", script],
    {
      env: { HTTPS_PROXY: "http://127.0.0.1:18790", UNRELATED_PARENT_VALUE: "parent-only" },
      timeout: 10_000,
    },
  );
});

test("Strands routing keeps explicit connection factories on the provider proxy", async (t) => {
  const observed: Array<string | undefined> = [];
  const proxy = createServer((request, response) => {
    observed.push(request.url);
    response.end("proxy reached");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  const preload = new URL("../../deploy/runtime/strands-box/proxy-preload.mjs", import.meta.url);
  // ws supplies a connection factory; Node otherwise skips the global Agent
  // and attempts direct DNS. The deliberately unresolved target must reach
  // this actual HTTP proxy without opening a direct connection.
  const script = `
    import http from "node:http";
    import net from "node:net";
    await import(${JSON.stringify(preload.href)});
    for (const withUrl of [false, true]) {
      const body = await new Promise((resolve, reject) => {
        const options = { hostname: "unresolvable.invalid", path: "/", createConnection: net.connect };
        const callback = (response) => {
          let body = "";
          response.on("data", (chunk) => { body += chunk; });
          response.on("end", () => resolve(body));
        };
        const request = withUrl
          ? http.request(new URL("http://unresolvable.invalid/"), options, callback)
          : http.request(options, callback);
        request.setTimeout(3000, () => request.destroy(new Error("proxy timeout")));
        request.on("error", reject);
        request.end();
      });
      if (body !== "proxy reached") throw new Error("wrong response");
    }
    http.globalAgent.destroy();
  `;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], {
    env: { HTTP_PROXY: `http://127.0.0.1:${tcpPort(proxy)}`, NO_PROXY: "" },
    timeout: 10_000,
  });
  assert.deepEqual(observed, ["http://unresolvable.invalid/", "http://unresolvable.invalid/"]);
});

test(
  "a loopback readiness probe retains capacity when all session channels are busy",
  { timeout: 10000 },
  async (t) => {
    const h = await supervisor(t);
    for (let i = 0; i < MAX_CHANNELS; i++) {
      const socket = await h.client();
      socket.write(`GET / HTTP/1.1\r\nAuthorization: Bearer ${h.token}\r\n\r\n`);
    }
    const probe = await h.client(true);
    probe.write(`GET / HTTP/1.1\r\nAuthorization: Bearer ${h.token}\r\nx-oce-readiness: 1\r\n\r\n`);
    for (let i = 0; i < 100 && !h.frames.some((f) => f.type === "probe"); i++) {
      await delay(10);
    }
    assert.equal(h.frames.filter((f) => f.type === "open").length, MAX_CHANNELS);
    assert.equal(h.frames.filter((f) => f.type === "probe").length, 1);
  },
);

test("a terminal frame flushes queued TCP output", { timeout: 10000 }, async (t) => {
  const { client, socket } = await tcpPair(t);
  const chunks: Buffer[] = [];
  client.on("data", (chunk) => {
    assert.ok(Buffer.isBuffer(chunk));
    chunks.push(chunk);
  });
  const end = once(client, "end");
  const body = Buffer.alloc(CHUNK, 97);
  // Corking leaves writes in the real socket queue when the terminal frame arrives.
  socket.cork();
  deliver({ type: "data", data: body.toString("base64") }, socket);
  deliver({ type: "close" }, socket);
  socket.uncork();
  await end;
  assert.deepEqual(Buffer.concat(chunks), body);
});

test(
  "the policy proxy delivers the complete response to a slow reader at EOF",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "strands-policy-eof-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const payload = Buffer.alloc(5 * 1024 * 1024 + 17, 0x4f);
    const upstream = createTcpServer((socket) => {
      socket.once("data", () => socket.end(payload));
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    t.after(() => upstream.close());
    const client = join(directory, "read-response.cjs");
    // The synthetic native command speaks TCP through the proxy inherited from inner.mjs.
    await writeFile(
      client,
      `
    const net=require("node:net"), crypto=require("node:crypto");
    const proxy=new URL(process.env.HTTP_PROXY);
    const socket=net.connect(Number(proxy.port),proxy.hostname);
    const hash=crypto.createHash("sha256");
    socket.on("connect",()=>{
      socket.write("GET http://example.invalid/ HTTP/1.1\\r\\nHost: example.invalid\\r\\n\\r\\n");
      socket.pause();setTimeout(()=>socket.resume(),250);
    });
    socket.on("data",bytes=>hash.update(bytes));
    socket.on("end",()=>console.error("digest="+hash.digest("hex")));
  `,
    );
    const manifest = join(directory, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        command: ["/bin/sh", "-c", 'unset NODE_OPTIONS; exec "$0" "$1"', process.execPath, client],
        environment: {},
        workspace: directory,
        port: 1,
      }),
    );
    const inner = spawn(
      process.execPath,
      [new URL("../../deploy/runtime/strands-box/inner.mjs", import.meta.url).pathname, manifest],
      {
        env: {
          ...process.env,
          HTTPS_PROXY: "http://127.0.0.1:" + tcpPort(upstream),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    t.after(() => inner.kill());
    let result = "";
    inner.stderr.setEncoding("utf8").on("data", (chunk: unknown) => {
      assert.ok(typeof chunk === "string");
      result += chunk;
    });
    const [code]: unknown[] = await once(inner, "exit");
    assert.equal(code, 0, result);
    assert.ok(
      result.includes("digest=" + createHash("sha256").update(payload).digest("hex")),
      result,
    );
  },
);

test(
  "policy proxy connections release capacity after upstream EOF with half-open clients",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "strands-policy-capacity-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const request = "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n";
    const refusal = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    let requests = 0;
    const upstream = createTcpServer((socket) => {
      socket.on("error", () => socket.destroy());
      socket.once("data", () => {
        requests++;
        socket.end(refusal);
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    t.after(() => upstream.close());

    const manifest = join(directory, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        command: ["/bin/sh", "-c", 'printf "%s\\n" "$HTTP_PROXY" >&2; exec /bin/sleep 15'],
        environment: {},
        workspace: directory,
        port: 1,
      }),
    );
    const inner = spawn(
      process.execPath,
      [new URL("../../deploy/runtime/strands-box/inner.mjs", import.meta.url).pathname, manifest],
      {
        env: { HTTPS_PROXY: "http://127.0.0.1:" + tcpPort(upstream) },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    t.after(() => inner.kill());
    const output = createInterface({ input: inner.stderr });
    t.after(() => output.close());
    const [proxyUrl]: unknown[] = await once(output, "line");
    assert.ok(typeof proxyUrl === "string");
    const proxy = new URL(proxyUrl);

    const attempts = MAX_CHANNELS * 2 + 4;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const client = connect({
        host: proxy.hostname,
        port: Number(proxy.port),
        allowHalfOpen: true,
      });
      // Keep the write half open after the proxy sends EOF, until all attempts complete.
      t.after(() => client.destroy());
      client.setEncoding("utf8");
      let response = "";
      client.on("data", (chunk: string) => {
        response += chunk;
      });
      client.setTimeout(3000, () => client.destroy(new Error("Timed out waiting for proxy EOF")));
      const ended = once(client, "end");
      client.write(request);
      await ended;
      client.setTimeout(0);
      assert.equal(response, refusal, `request ${attempt}`);
    }
    assert.equal(requests, attempts);
  },
);

test(
  "stock version probe requires a successful exact version and reaps on abort or timeout",
  { timeout: 12_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "stock-version-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const env = { PATH: "/usr/bin:/bin" };
    const ok = 'test "$#" = 1 && test "$1" = --version || exit 1\necho "strands-box 0.3.3"';
    const box = await writeCommand(directory, "box", ok);
    await requireStockVersion(box, env, t.signal);
    await writeCommand(directory, "box", 'echo "strands-box 0.3.30"');
    await assert.rejects(requireStockVersion(box, env, t.signal), /version check failed/u);
    await writeCommand(directory, "box", ok + "\nexit 1");
    await assert.rejects(requireStockVersion(box, env, t.signal), /version check failed/u);

    for (const mode of ["abort", "timeout"]) {
      // Even valid output is insufficient while the probe is still running.
      // Ignore TERM so a timeout that only asks the probe to stop will hang.
      const hanging = await writeCommand(
        directory,
        mode,
        ok + '\ntrap "" TERM\necho $$ > "$0.pid"\nexec sleep 15',
      );
      const controller = new AbortController();
      const probe = requireStockVersion(
        hanging,
        env,
        controller.signal,
        mode === "timeout" ? 2000 : 10_000,
      );
      const rejected = assert.rejects(
        probe,
        mode === "abort" ? { name: "AbortError" } : /version check failed/u,
      );
      if (mode === "abort") {
        while (!(await readFile(hanging + ".pid", "utf8").catch(() => ""))) {
          await delay(10, undefined, { signal: t.signal });
        }
        controller.abort();
      }
      await rejected;
      const pid = Number(await readFile(hanging + ".pid", "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  },
);

test(
  "stock control connection honors AbortSignal without waiting for timeout",
  { timeout: 5000 },
  async (t) => {
    const missing = "missing-control.sock";
    const directory = await socketDirectory(t, "stock-abort-", { longest: missing });
    const path = join(directory, missing);

    const preAborted = new AbortController();
    const initialCause = new Error("already stopped");
    preAborted.abort(initialCause);
    await assert.rejects(
      connectStockControl(path, 60_000, preAborted.signal),
      (error: unknown) => error === initialCause,
    );

    // Use a listening peer. A failed connect could take the retry path and mask
    // a missing abort handler on the in-flight socket.
    const livePath = join(directory, "listening.sock");
    const listener = createTcpServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => listener.listen(livePath, resolve));
    t.after(() => listener.close());
    const connected = await connectStockControl(livePath);
    connected.destroy();
    const connecting = new AbortController();
    const cause = new Error("stopped during connect");
    const inFlight = connectStockControl(livePath, 60_000, connecting.signal);
    connecting.abort(cause);
    await assert.rejects(inFlight, (error: unknown) => error === cause);

    const controller = new AbortController();
    const started = performance.now();
    const pending = connectStockControl(path, 60_000, controller.signal);
    const timer = setTimeout(() => controller.abort(), 50);
    t.after(() => clearTimeout(timer));
    await assert.rejects(pending, { name: "AbortError" });
    assert.ok(
      performance.now() - started < 2000,
      "aborted control polling must exit promptly instead of waiting for the full timeout",
    );
  },
);

test(
  "contained proxy survives a disconnected Gateway client and a reset policy connection",
  { timeout: 15000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "strands-inner-resilience-"));
    t.after(() => rm(directory, { recursive: true, force: true }));

    const nativeSockets: Socket[] = [];
    const native = createTcpServer((socket) => {
      nativeSockets.push(socket);
      socket.on("error", () => {});
      socket.pipe(socket);
    });
    await new Promise<void>((resolve) => native.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      for (const socket of nativeSockets) {
        socket.destroy();
      }
      native.close();
    });

    const refusal = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
    const requests: string[] = [];
    const upstream = createTcpServer((socket) => {
      socket.on("error", () => socket.destroy());
      let header = "";
      socket.setEncoding("latin1");
      socket.on("data", (chunk: string) => {
        header += chunk;
        if (!header.includes("\r\n\r\n")) {
          return;
        }
        requests.push(header);
        if (requests.length === 1) {
          socket.resetAndDestroy();
        } else {
          socket.end(refusal);
        }
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    t.after(() => upstream.close());

    const manifest = join(directory, "manifest.json");
    await writeFile(
      manifest,
      JSON.stringify({
        port: tcpPort(native),
        gateway: { host: "gateway.invalid", port: 18789 },
        command: ["/bin/sh", "-c", 'printf "%s\\n" "$HTTP_PROXY" >&2; exec /bin/sleep 30'],
        environment: {},
        workspace: directory,
      }),
    );

    const inner = spawn(
      process.execPath,
      [new URL("../../deploy/runtime/strands-box/inner.mjs", import.meta.url).pathname, manifest],
      {
        env: { HTTPS_PROXY: "http://127.0.0.1:" + tcpPort(upstream) },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    t.after(async () => {
      if (inner.exitCode === null) {
        const ended = once(inner, "exit");
        inner.kill("SIGTERM");
        await ended;
      }
    });

    const stderrLines = createInterface({ input: inner.stderr });
    t.after(() => stderrLines.close());
    const [proxyUrl]: unknown[] = await once(stderrLines, "line");
    assert.ok(typeof proxyUrl === "string");
    const proxy = new URL(proxyUrl);

    const frames: Frame[] = [];
    const sink = new PassThrough();
    sink.resume();
    framed(
      inner.stdout,
      sink,
      (frame: unknown) => {
        assertFrame(frame);
        frames.push(frame);
      },
      () => {},
    );
    const send = (frame: Frame) => inner.stdin.write(JSON.stringify(frame) + "\n");

    // Establish an unrelated native channel that must survive per-channel proxy failures.
    const healthyId = randomUUID();
    send({ id: healthyId, type: "open" });
    for (let i = 0; nativeSockets.length < 1 && i < 100; i++) {
      await delay(10);
    }
    assert.equal(nativeSockets.length, 1);

    // Let the real supervisor start the connection. Delay delivery of its reply
    // so the client can reset while the contained proxy is waiting for it.
    const peer = await supervisor(t);
    peer.onGateway((socket) => {
      t.after(() => socket.destroy());
      socket.resume();
    });
    const accepted = new Promise<Socket>((resolve) => peer.gateway.once("connection", resolve));
    const gwClient = connect({ host: proxy.hostname, port: Number(proxy.port) });
    gwClient.on("error", () => {});
    t.after(() => gwClient.destroy());
    gwClient.write("CONNECT gateway.invalid:18789 HTTP/1.1\r\nHost: gateway.invalid:18789\r\n\r\n");
    for (let i = 0; !frames.some((frame) => frame.type === "open") && i < 100; i++) {
      await delay(10);
    }
    const gwOpen = frames.find((frame) => frame.type === "open");
    assert.ok(gwOpen);
    peer.reader.write(JSON.stringify(gwOpen) + "\n");
    gwClient.resetAndDestroy();
    const gatewaySocket = await accepted;
    const gatewayClosed = once(gatewaySocket, "close");
    const abort = () => frames.find((frame) => frame.id === gwOpen.id && frame.type === "abort");
    const opened = () =>
      peer.frames.find((frame) => frame.id === gwOpen.id && frame.type === "opened");
    for (let i = 0; (!abort() || !opened()) && i < 100; i++) {
      await delay(10);
    }
    const outbound = abort();
    const inbound = opened();
    assert.ok(outbound && inbound);
    send(inbound);
    peer.reader.write(JSON.stringify(outbound) + "\n");
    await gatewayClosed;

    // Require an actual request at the policy peer before it resets the first connection.
    const abortedClient = connect({ host: proxy.hostname, port: Number(proxy.port) });
    t.after(() => abortedClient.destroy());
    abortedClient.on("error", () => {});
    const first = "CONNECT first.invalid:443 HTTP/1.1\r\nHost: first.invalid:443\r\n\r\n";
    const closed = new Promise<void>((resolve) => abortedClient.once("close", () => resolve()));
    abortedClient.write(first);
    await closed;
    assert.deepEqual(requests, [first]);

    const okClient = connect({ host: proxy.hostname, port: Number(proxy.port) });
    t.after(() => okClient.destroy());
    let okResponse = "";
    okClient.setEncoding("utf8");
    okClient.on("data", (chunk: string) => {
      okResponse += chunk;
    });
    const okEnded = once(okClient, "end");
    const second = "CONNECT example.invalid:443 HTTP/1.1\r\nHost: example.invalid:443\r\n\r\n";
    okClient.write(second);
    await okEnded;
    assert.deepEqual(requests, [first, second]);
    assert.equal(okResponse, refusal);

    // Confirm the original native channel and inner.mjs process are still alive.
    send({
      id: healthyId,
      type: "data",
      data: Buffer.from("channel-still-alive").toString("base64"),
    });
    const echoed = () =>
      Buffer.concat(
        frames
          .filter(
            (frame): frame is Extract<Frame, { type: "data" }> =>
              frame.id === healthyId && frame.type === "data",
          )
          .map((frame) => Buffer.from(frame.data, "base64")),
      ).toString();
    for (let i = 0; i < 100 && !echoed().includes("channel-still-alive"); i++) {
      await delay(10);
    }
    assert.ok(echoed().includes("channel-still-alive"));
    assert.equal(inner.exitCode, null);
  },
);

test("Strands Gateway drops a late open and isolates a congested first write", async (t) => {
  const { socket } = await tcpPair(t);
  const head = Buffer.from("POST / HTTP/1.1\r\n\r\n");
  const sent: unknown[] = [];
  socket.destroy();
  // A plain request has no CONNECT response write to detect the dead socket.
  openGatewayChannel(socket, randomUUID(), (frame: unknown) => sent.push(frame), head, head);
  assert.deepEqual(sent, []);

  const live = await tcpPair(t);
  const reader = new PassThrough();
  const writer = new PassThrough();
  t.after(() => {
    reader.destroy();
    writer.destroy();
  });
  const send = framed(
    reader,
    writer,
    () => {},
    () => {},
  );
  writer.cork();
  writer.write(Buffer.alloc(MAX_BUFFER));
  assert.equal(writer.writableLength, MAX_BUFFER);
  openGatewayChannel(live.socket, randomUUID(), send, head, head);
  assert.equal(live.socket.destroyed, true);
  assert.equal(writer.destroyed, false);
  assert.equal(writer.writableLength, MAX_BUFFER);
});

// Fill the actual shared stream exactly, with valid frames for an admitted
// channel. JSON whitespace keeps the boundary independent of UUID contents.
function congest(writer: PassThrough, id: string) {
  writer.cork();
  const line = JSON.stringify({ id, type: "data", data: "eA==" }).padEnd(CHUNK - 1) + "\n";
  for (let i = 0; i < MAX_BUFFER / CHUNK; i++) {
    writer.write(line);
  }
  assert.equal(writer.writableLength, MAX_BUFFER);
}

test(
  "Strands congested channel releases both ends and restores supervisor capacity",
  { timeout: 20000 },
  async (t) => {
    for (const scenario of ["first write", "close", "abort", "opened"]) {
      const harness = await supervisor(t);
      // Keep the real Gateway connections open until the relay closes them.
      harness.gateway.removeAllListeners("connection");
      const sockets = new Map<string, Socket>();
      const inbound: Frame[] = [];
      const outbound: Frame[] = [];
      harness.reader.on("data", (b: Buffer) => {
        for (const line of b.toString().trimEnd().split("\n")) {
          outbound.push(parseFrame(line));
        }
      });
      let failures = 0;
      const send = framed(
        harness.writer,
        harness.reader,
        (message: unknown) => {
          assertFrame(message);
          inbound.push(message);
          const socket = sockets.get(message.id);
          if (socket && message.type !== "opened") {
            deliver(message, socket);
          }
        },
        () => failures++,
      );
      async function open(expectAck = true) {
        const { client, socket } = await tcpPair(t);
        const id = randomUUID();
        sockets.set(id, socket);
        relay(socket, id, send, () => sockets.delete(id));
        const connected = new Promise<Socket>((resolve) =>
          harness.gateway.once("connection", resolve),
        );
        send({ id, type: "open" });
        const peer = await connected;
        t.after(() => peer.destroy());
        if (expectAck) {
          for (
            let i = 0;
            i < 100 && !inbound.some((f) => f.id === id && f.type === "opened");
            i++
          ) {
            await delay(10);
          }
          assert.ok(inbound.some((f) => f.id === id && f.type === "opened"));
        }
        return { id, client, socket, peer };
      }
      const healthy = await open();
      for (let i = 1; i < MAX_CHANNELS - 1; i++) {
        await open();
      }
      const reverse = scenario === "abort" || scenario === "opened";
      const writer = reverse ? harness.writer : harness.reader;
      if (scenario === "opened") {
        congest(writer, healthy.id);
      }
      const victim = await open(scenario !== "opened");
      if (scenario !== "opened") {
        congest(writer, victim.id);
      }
      const localClosed = once(victim.socket, "close");
      const peerClosed = victim.peer.closed ? Promise.resolve() : once(victim.peer, "close");
      victim.client.resume();
      victim.peer.resume();
      let received = "";
      victim.peer.on("data", (b: Buffer) => (received += b.toString()));
      if (scenario === "first write") {
        const head = Buffer.from("GET / HTTP/1.1\r\n\r\n");
        openGatewayChannel(victim.socket, victim.id, send, head, head);
      } else if (scenario === "close") {
        victim.client.end();
      } else if (scenario === "abort") {
        victim.peer.resetAndDestroy();
      }
      // The local terminal must be queued behind the accepted frames, even
      // when there is no room left in the ordinary data budget.
      for (let i = 0; i < 100 && writer.writableLength === MAX_BUFFER; i++) {
        await delay(10);
      }
      assert.ok(writer.writableLength > MAX_BUFFER, scenario);
      const source = reverse ? healthy.client : healthy.peer;
      const target = reverse ? healthy.peer : healthy.client;
      const alive = once(target, "data");
      source.write("still live");
      assert.deepEqual((await alive)[0], Buffer.from("still live"));
      writer.uncork();
      await Promise.all([localClosed, peerClosed]);
      assert.ok(!sockets.has(victim.id));
      const sent = (reverse ? inbound : outbound).filter((f) => f.id === victim.id);
      const before = reverse ? (scenario === "opened" ? [] : ["opened"]) : ["open"];
      const data =
        scenario === "opened" ? [] : Array.from({ length: MAX_BUFFER / CHUNK }, () => "data");
      assert.deepEqual(
        sent.map((f) => f.type),
        [...before, ...data, scenario === "close" ? "close" : "abort"],
        scenario,
      );
      if (scenario === "close") {
        assert.equal(received, "x".repeat(MAX_BUFFER / CHUNK));
      }
      const drained = once(target, "data");
      source.write("after drain");
      assert.deepEqual((await drained)[0], Buffer.from("after drain"));
      // Reaching the Gateway proves its supervisor slot was actually freed.
      const replacement = await open();
      const echo = once(replacement.peer, "data");
      replacement.client.write("capacity restored");
      assert.deepEqual((await echo)[0], Buffer.from("capacity restored"));
      assert.equal(failures, 0);
      assert.equal(sockets.size, MAX_CHANNELS, scenario);
    }
  },
);

test("Strands terminal delivery is bounded and stops closed on loss or channel ID reuse", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const failure of ["limit", "timeout", "reuse", "writer"]) {
    const reader = new PassThrough();
    const writer = new PassThrough();
    writer.resume();
    let failures = 0;
    const send = framed(
      reader,
      writer,
      () => assert.fail("pending ID reopened"),
      () => failures++,
    );
    const id = randomUUID();
    // A synchronous writer must not spend the reserve waiting on next-tick callbacks.
    const limit = MAX_CHANNELS + PROBE_CHANNELS;
    for (let i = 0; i <= limit; i++) {
      send({ id: randomUUID(), type: "close" });
    }
    congest(writer, id);
    send({ id, type: "abort" });
    const terminalBytes = writer.writableLength - MAX_BUFFER;
    assert.equal(terminalBytes, Buffer.byteLength(JSON.stringify({ id, type: "abort" }) + "\n"));
    assert.equal(failures, 0);
    if (failure === "limit") {
      for (let i = 1; i < limit; i++) {
        send({ id: randomUUID(), type: "close" });
      }
      assert.equal(failures, 0);
      send({ id: randomUUID(), type: "close" });
      assert.equal(writer.writableLength, MAX_BUFFER + limit * terminalBytes);
    } else if (failure === "timeout") {
      t.mock.timers.tick(30000);
    } else if (failure === "reuse") {
      reader.write(JSON.stringify({ id, type: "open" }) + "\n");
    } else {
      writer.destroy();
      send({ id: randomUUID(), type: "close" });
    }
    assert.equal(failures, 1, failure);
    assert.throws(() => send({ id: randomUUID(), type: "open" }), /Transport stopped/u);
    writer.destroy();
    reader.destroy();
    t.mock.timers.tick(30000);
    assert.equal(failures, 1);
  }
});

test("Strands policy channel releases both sockets when its first write fails", async (t) => {
  const { socket } = await tcpPair(t);
  const { socket: upstream } = await tcpPair(t);
  // Hold the real socket at the transport limit before the connect callback's write.
  upstream.cork();
  upstream.write(Buffer.alloc(MAX_BUFFER));
  assert.equal(upstream.writableLength, MAX_BUFFER);
  pipePolicyChannel(socket, upstream, Buffer.from("CONNECT example.invalid:443 HTTP/1.1\r\n\r\n"));
  assert.equal(upstream.destroyed, true);
  assert.equal(socket.destroyed, true);

  const gone = await tcpPair(t);
  const waiting = await tcpPair(t);
  gone.socket.destroy();
  pipePolicyChannel(gone.socket, waiting.socket, Buffer.from("must not be sent"));
  assert.equal(waiting.socket.destroyed, true);
});

test(
  "stock control waits for its pin, connects once and stops the child on loss",
  { timeout: 5000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "stock-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = await testSocketPath(t, "control.sock");
    const receipt = join(directory, "certificate");
    const { cert } = await harnessTlsFixture(t);
    const waiting = acceptStockControl(cert, path, receipt, 3000);
    await assert.rejects(connectStockControl(path, 25), /timed out/u);
    await writeFile(receipt, cert);
    const [workload, trusted] = await Promise.all([connectStockControl(path, 3000), waiting]);
    const child = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    const { done, stop } = pipeStockBox(workload, child);
    t.after(() => {
      trusted.destroy();
      stop();
    });
    await assert.rejects(connectStockControl(path, 15), /timed out/u);
    const response = once(trusted, "data");
    trusted.write("probe\n");
    assert.equal((await response)[0].toString(), "probe\n");
    trusted.end();
    assert.equal(await done, 1);
    assert.equal(child.signalCode, "SIGTERM");
  },
);

test("a missing pin or a replacement Pod cannot activate stock control", async (t) => {
  const first = await harnessTlsFixture(t);
  const replacement = await harnessTlsFixture(t);
  const path = await testSocketPath(t, "control.sock");
  const receipt = join(first.directory, "receipt");
  await assert.rejects(acceptStockControl(first.cert, path, receipt, 10), /receipt timed out/u);
  await writeFile(receipt, first.cert);
  await assert.rejects(acceptStockControl(replacement.cert, path, receipt), /receipt mismatch/u);
  await assert.rejects(connectStockControl(path, 15), /timed out/u);
});

test("stock bootstrap refuses missing or overridden placeholders without logging credentials", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "stock-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = join(directory, "workload.json");
  const secret = "synthetic-model-credential";
  const placeholder = { OPENAI_API_KEY: `strands_box_${"a".repeat(64)}` };
  for (const { env, environment, secretEnvironment } of [
    { env: {}, environment: {} },
    { env: { OPENAI_API_KEY: secret }, environment: {} },
    { env: { ...placeholder, OCE_STRANDS_OPENAI_KEY: secret }, environment: {} },
    { env: placeholder, environment: { OPENAI_API_KEY: secret } },
    { env: placeholder, environment: {}, secretEnvironment: { OPENAI_API_KEY: "/private/key" } },
  ]) {
    await writeFile(
      manifest,
      JSON.stringify({ stockTransport: true, environment, secretEnvironment }),
    );
    const child = spawnSync(process.execPath, ["deploy/runtime/strands-box/inner.mjs", manifest], {
      env,
      encoding: "utf8",
      timeout: 3000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Invalid Strands Box credential environment/u);
    assert.ok(!child.stderr.includes(secret));
    assert.equal(child.stdout, "");
  }
});
test(
  "only Worker diagnostics expose held versions and a fresh challenge on the pinned control channel",
  { timeout: 10000 },
  async (t) => {
    const tls = await harnessTlsFixture(t);
    const { directory } = tls;
    const { listener, launcher } = await controlPair(t, tls, "control.sock");
    const sourceId = `cs_${randomUUID()}`;
    const target = {
      sourceId,
      configurationId: `cfg_${randomUUID()}`,
      sources: [
        {
          sourceId,
          bindingRef: "model",
          environment: "CODEX_ACCESS_TOKEN",
          presentation: "bearer",
          rotating: true,
          credsd: ["model"],
        },
      ],
    };
    const owner = {
      configurationId: target.configurationId,
      podUid: randomUUID(),
      sandboxId: randomUUID(),
    };
    const account = { accountId: randomUUID(), planType: "plus", isFedramp: false };
    const initial = {
      version: randomUUID(),
      value: randomUUID(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const delivery = { sourceId, ...initial };
    const { diagnostic, server } = await supervisor(t, {
      staged: { tls, control: listener, target },
    });
    const route = "/revisions/test-revision/readiness";
    const status = async () => {
      const response = await diagnostic(route);
      assert.match(response, /200 OK/u);
      assert.equal(response.includes(delivery.value), false);
      return JSON.parse(response.split("\r\n\r\n")[1]!) as {
        state: string;
        staged?: {
          released: boolean;
          challenge: string;
          materialProof: string;
          configHash: string;
          policyHash: string;
          versions: Record<string, string>;
        };
      };
    };
    assert.deepEqual(await status(), { state: "starting" });
    const materialPath = join(directory, "material.json");
    const releasePath = join(directory, "release");
    const hold = (control: Socket) =>
      holdStockCredentials(
        control,
        target,
        owner.podUid,
        "config",
        "policy",
        materialPath,
        releasePath,
      );
    const proofKey = createHash("sha256").update(randomUUID()).digest("hex");
    await writeFile(materialPath, JSON.stringify({ ...owner, proofKey, deliveries: [delivery] }));
    const stagedRecord = once(listener, "data");
    const pending = hold(launcher);
    await stagedRecord;
    assert.match(await diagnostic(route, { listener: server }), /404 Not Found/u);
    assert.match(await diagnostic(route, { bearer: "wrong" }), /401 Unauthorized/u);
    assert.match(await diagnostic("/", { listener: server }), /503 Service Unavailable/u);
    const { staged } = await status();
    assert.ok(staged);
    const { released, materialProof, ...receipt } = staged;
    assert.match(materialProof, /^[a-f0-9]{64}$/u);
    assert.equal(released, false);
    assert.match(receipt.challenge, /^[a-f0-9]{64}$/u);
    assert.equal(receipt.configHash, createHash("sha256").update("config").digest("hex"));
    assert.equal(receipt.policyHash, createHash("sha256").update("policy").digest("hex"));
    assert.deepEqual(receipt.versions, { [target.sourceId]: delivery.version });
    const releasedRecord = once(listener, "data");
    await writeFile(releasePath, JSON.stringify({ ...owner, ...receipt, account }));
    const held = await pending;
    assert.deepEqual(held.account, account);
    assert.deepEqual(held.credsd, [
      { credential: "model", sourceId, rotating: true, format: "bearer", initial },
    ]);
    await releasedRecord;
    // Release alone cannot assert native readiness. Workload frames cannot change the receipt.
    assert.deepEqual(await status(), {
      state: "starting",
      staged: { ...receipt, materialProof, released: true },
    });
    const closed = once(server, "close");
    launcher.write(JSON.stringify(receipt) + "\n");
    await closed;

    // Even a fresh control connection with the same files cannot replay the first release.
    const { launcher: nextLauncher } = await controlPair(t, tls, "next.sock");
    await assert.rejects(hold(nextLauncher), /Invalid stock Strands Box release/u);
    for (const invalid of [
      { ...owner, deliveries: [delivery] },
      { ...owner, proofKey, podUid: randomUUID(), deliveries: [delivery] },
      { ...owner, proofKey, deliveries: [{ ...delivery, sourceId: randomUUID() }] },
      { ...owner, proofKey, deliveries: [{ ...delivery, expiresAt: Date.now() + 3600000 }] },
    ]) {
      await writeFile(materialPath, JSON.stringify(invalid));
      await assert.rejects(hold(nextLauncher), /Invalid stock Strands Box delivery/u);
    }
  },
);

test(
  "Strands workspace outcome accepts held baseline, migration, and state-lock checks and rejects invalid payloads",
  { timeout: 5000 },
  async (t) => {
    const socketPath = await testSocketPath(t, "outcome.sock");
    let payload = "";
    const server = createTcpServer((socket) => {
      socket.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    t.after(() => server.close());

    payload = JSON.stringify({ state: "ready" });
    assert.equal(await readWorkspaceOutcome(socketPath), undefined);

    const failure = {
      component: "agent",
      check: "gateway-state-lock",
      checkedAt: "2026-11-30T20:00:00.000Z",
      code: "UNAVAILABLE",
    };
    const held = { state: "failed", runtimeFailure: failure };
    for (const check of ["workspace-baseline", "state-migration"]) {
      const expected = { ...failure, check };
      payload = JSON.stringify({ ...held, runtimeFailure: expected });
      assert.deepEqual(await readWorkspaceOutcome(socketPath), expected);
    }
    payload = JSON.stringify(held);
    const startupFailure: unknown = await readWorkspaceOutcome(socketPath);
    const harness = await supervisor(t, {
      heldStatus: (path) => nativeStatus(path, startupFailure),
    });
    const [headers, body] = (await harness.diagnostic()).split("\r\n\r\n");
    assert.ok(headers && body);
    assert.match(headers, /^HTTP\/1\.1 200 OK/u);
    assert.deepEqual(JSON.parse(body), held);

    // Startup stopped before Box launched. The same bearer cannot open a native session.
    const native = await harness.client();
    let response = "";
    native.setEncoding("utf8");
    native.on("data", (chunk: string) => {
      response += chunk;
    });
    const ended = once(native, "end");
    native.write(`GET / HTTP/1.1\r\nAuthorization: Bearer ${harness.token}\r\n\r\n`);
    await ended;
    assert.match(response, /^HTTP\/1\.1 503 Service Unavailable/u);
    assert.deepEqual(harness.frames, []);

    for (const invalid of [
      { ...held, runtimeFailure: { ...failure, check: "unknown-check" } },
      { ...held, runtimeFailure: { ...failure, component: "gateway" } },
      { ...held, runtimeFailure: { ...failure, code: "LOGIN_FAILED" } },
      { ...held, runtimeFailure: { ...failure, checkedAt: "not-a-date" } },
      null,
      { state: "unknown" },
    ]) {
      payload = JSON.stringify(invalid);
      await assert.rejects(readWorkspaceOutcome(socketPath), /Invalid workspace outcome/u);
    }

    payload = "x".repeat(1025);
    await assert.rejects(readWorkspaceOutcome(socketPath), /Invalid workspace outcome size/u);
  },
);

test(
  "stock staging routes direct static and rotating Sources to credsd, binds all initial deliveries, and inner.mjs enforces phantoms",
  { timeout: 10000 },
  async (t) => {
    const tls = await harnessTlsFixture(t);
    const { directory } = tls;
    const modelSourceId = `cs_${randomUUID()}`;
    const staticDirectId = `cs_${randomUUID()}`;
    const oauthDirectId = `cs_${randomUUID()}`;
    const configurationId = `cfg_${randomUUID()}`;
    const target = {
      sourceId: modelSourceId,
      configurationId,
      sources: [
        {
          sourceId: modelSourceId,
          bindingRef: "model",
          environment: "OPENAI_API_KEY",
          presentation: "bearer",
          rotating: false,
          credsd: ["model"],
        },
        {
          sourceId: staticDirectId,
          bindingRef: `credential_source:${staticDirectId}`,
          environment: "STRIPE_API_KEY",
          presentation: "bearer",
          rotating: false,
          credsd: ["api_0"],
        },
        {
          sourceId: oauthDirectId,
          bindingRef: `credential_source:${oauthDirectId}`,
          environment: "LINEAR_TOKEN",
          presentation: "bearer",
          rotating: true,
          credsd: ["api_1"],
        },
      ],
    };
    const owner = { configurationId, podUid: randomUUID(), sandboxId: randomUUID() };
    const modelDelivery = {
      sourceId: modelSourceId,
      version: "model-v1",
      value: "sk-model-synthetic-value-1234",
    };
    const staticDelivery = {
      sourceId: staticDirectId,
      version: "stripe-v1",
      value: "sk-stripe-synthetic-value-5678",
    };
    const oauthDelivery = {
      sourceId: oauthDirectId,
      version: "linear-v1",
      value: "lin-oauth-synthetic-value-9012",
      expiresAt: "2026-12-01T02:00:00.000Z",
    };
    const { listener, launcher } = await controlPair(t, tls, "direct-control.sock");
    const { diagnostic } = await supervisor(t, {
      staged: { tls, control: listener, target },
    });
    const materialPath = join(directory, "direct-material.json");
    const releasePath = join(directory, "direct-release");
    const proofKey = createHash("sha256").update(randomUUID()).digest("hex");
    await writeFile(
      materialPath,
      JSON.stringify({
        ...owner,
        proofKey,
        deliveries: [modelDelivery, staticDelivery, oauthDelivery],
      }),
    );
    const stagedRecord = once(listener, "data");
    const pending = holdStockCredentials(
      launcher,
      target,
      owner.podUid,
      "box-config",
      "box-policy",
      materialPath,
      releasePath,
    );
    await stagedRecord;
    const response = await diagnostic("/revisions/test-revision/readiness");
    const body = JSON.parse(response.split("\r\n\r\n")[1]!) as {
      staged: {
        challenge: string;
        materialProof: string;
        configHash: string;
        policyHash: string;
        versions: Record<string, string>;
      };
    };
    const expectedProof = createHmac("sha256", Buffer.from(proofKey, "hex"))
      .update(body.staged.challenge)
      .update(JSON.stringify([modelDelivery, staticDelivery, oauthDelivery]))
      .digest("hex");
    assert.equal(body.staged.materialProof, expectedProof);
    assert.deepEqual(body.staged.versions, {
      [modelSourceId]: "model-v1",
      [staticDirectId]: "stripe-v1",
      [oauthDirectId]: "linear-v1",
    });
    const { challenge, configHash, policyHash, versions } = body.staged;
    await writeFile(
      releasePath,
      JSON.stringify({ ...owner, challenge, configHash, policyHash, versions }),
    );
    const held = await pending;
    assert.deepEqual(held.credsd, [
      {
        credential: "model",
        sourceId: modelSourceId,
        rotating: false,
        format: "bearer",
        initial: { version: modelDelivery.version, value: modelDelivery.value },
      },
      {
        credential: "api_0",
        sourceId: staticDirectId,
        rotating: false,
        format: "bearer",
        initial: {
          version: staticDelivery.version,
          value: staticDelivery.value,
        },
      },
      {
        credential: "api_1",
        sourceId: oauthDirectId,
        rotating: true,
        format: "bearer",
        initial: {
          version: oauthDelivery.version,
          value: oauthDelivery.value,
          expiresAt: oauthDelivery.expiresAt,
        },
      },
    ]);

    // Reject non-model descriptors lacking credsd or duplicating credsd credential names.
    for (const [label, badSources] of [
      [
        "missing-credsd",
        [
          target.sources[0]!,
          {
            sourceId: staticDirectId,
            bindingRef: `credential_source:${staticDirectId}`,
            environment: "STRIPE_API_KEY",
            presentation: "bearer",
            rotating: false,
          },
        ],
      ],
      ["empty-credsd", [target.sources[0]!, { ...target.sources[1]!, credsd: [] }]],
      [
        "dup-credsd",
        [target.sources[0]!, target.sources[1]!, { ...target.sources[2]!, credsd: ["api_0"] }],
      ],
    ] as const) {
      const { launcher: badControl } = await controlPair(t, tls, `bad-${label}.sock`);
      await assert.rejects(
        holdStockCredentials(
          badControl,
          { ...target, sources: badSources },
          owner.podUid,
          "box-config",
          "box-policy",
          materialPath,
          releasePath,
        ),
        /Invalid stock Strands Box source descriptor/u,
      );
    }

    // inner.mjs enforces phantom format on direct envs and rejects CREDSD_SOCKET or manifest overrides.
    const manifestPath = join(directory, "direct-workload.json");
    const validPhantoms = {
      OPENAI_API_KEY: `strands_box_${"a".repeat(64)}`,
      STRIPE_API_KEY: `strands_box_${"b".repeat(64)}`,
      LINEAR_TOKEN: `strands_box_${"c".repeat(64)}`,
    };
    const secretValue = "sk-never-logged-direct-secret";
    for (const { env, environment } of [
      // Missing direct phantom
      { env: { OPENAI_API_KEY: validPhantoms.OPENAI_API_KEY }, environment: {} },
      // Raw secret instead of phantom on direct env
      { env: { ...validPhantoms, STRIPE_API_KEY: secretValue }, environment: {} },
      // CREDSD_SOCKET leaked into child process.env
      { env: { ...validPhantoms, CREDSD_SOCKET: "/run/strands-box/credsd.sock" }, environment: {} },
      // CREDSD_SOCKET present in manifest.environment
      { env: validPhantoms, environment: { CREDSD_SOCKET: "/run/strands-box/credsd.sock" } },
      // Direct env overridden in manifest.environment
      { env: validPhantoms, environment: { STRIPE_API_KEY: secretValue } },
    ]) {
      await writeFile(
        manifestPath,
        JSON.stringify({
          stockTransport: true,
          stockStaged: target,
          environment,
          secretEnvironment: {},
        }),
      );
      const child = spawnSync(
        process.execPath,
        ["deploy/runtime/strands-box/inner.mjs", manifestPath],
        { env, encoding: "utf8", timeout: 3000 },
      );
      assert.equal(child.status, 1);
      assert.match(child.stderr, /Invalid Strands Box credential environment/u);
      assert.equal(child.stderr.includes(secretValue), false);
    }
  },
);
