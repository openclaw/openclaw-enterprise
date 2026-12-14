import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import { acceptStockControl } from "../../deploy/runtime/strands-box/stock-launch-transport.mjs";
import { credsdClient, credsdSocketPath } from "../fixtures/strands-box.ts";
import { harnessTlsFixture } from "../helpers/harness-tls.ts";
import { socketDirectory } from "../helpers/socket-directory.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const STOCK_LAUNCH_TRANSPORT_URL = new URL(
  "../../deploy/runtime/strands-box/stock-launch-transport.mjs",
  import.meta.url,
).href;

test("stock-credsd enforces byte-accurate MAX_REQUEST_BYTES framing on multi-byte UTF-8 payloads", async (t) => {
  const dir = await temporaryDirectory(t, "strands-credsd-bytes-");
  const socketPath = await credsdSocketPath(t);
  const server = await startStockCredsd({
    socketPath,
    refreshPath: join(dir, "tokens.json"),
    credentials: [
      {
        credential: "api_0",
        sourceId: "src-api",
        rotating: false,
        format: "bearer",
        initial: { version: "v1", value: "sk_live_static_token_123456" },
      },
    ],
  });
  t.after(() => server.close());

  const rpc = credsdClient(socketPath);

  // A valid multi-byte UTF-8 request under 64 KiB (20,000 3-byte chars ~ 60 KiB) succeeds.
  const underLimitId = "\u4e2d".repeat(20_000);
  const underLimitPayload =
    JSON.stringify({ jsonrpc: "2.0", id: underLimitId, method: "system/health" }) + "\n";
  assert.ok(Buffer.byteLength(underLimitPayload, "utf8") < 64 * 1024);
  const underLimitReply = await rpc({ id: underLimitId, method: "system/health" });
  assert.deepEqual(underLimitReply, {
    jsonrpc: "2.0",
    id: underLimitId,
    result: { protocol: 1 },
  });

  // A multi-byte UTF-8 character split across two socket chunks decodes intact.
  const splitPayload = Buffer.from(
    JSON.stringify({ jsonrpc: "2.0", id: "split-\u4e2d-id", method: "system/health" }) + "\n",
    "utf8",
  );
  const multibyteOffset = splitPayload.indexOf(Buffer.from("\u4e2d", "utf8"));
  assert.ok(multibyteOffset > 0);
  const splitReply = await new Promise<string>((resolve, reject) => {
    const socket = connect(socketPath);
    let data = "";
    socket.once("error", reject);
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      if (data.includes("\n")) {
        socket.end();
        resolve(data.trim());
      }
    });
    socket.once("connect", () => {
      socket.write(splitPayload.subarray(0, multibyteOffset + 1), () => {
        socket.write(splitPayload.subarray(multibyteOffset + 1));
      });
    });
  });
  assert.deepEqual(JSON.parse(splitReply), {
    jsonrpc: "2.0",
    id: "split-\u4e2d-id",
    result: { protocol: 1 },
  });

  // 25,000 3-byte UTF-8 chars have UTF-16 length <= 64 KiB (~25K) but exceed 64 KiB on the wire (~75 KiB).
  // The server must destroy the connection without replying, while staying healthy for subsequent clients.
  const oversizedPayload =
    JSON.stringify({
      jsonrpc: "2.0",
      id: "\u4e2d".repeat(25_000),
      method: "system/health",
    }) + "\n";
  assert.ok(oversizedPayload.length <= 64 * 1024);
  assert.ok(Buffer.byteLength(oversizedPayload, "utf8") > 64 * 1024);

  const oversizedOutcome = await new Promise<{ bytes: number }>((resolve) => {
    const socket = connect(socketPath);
    let bytes = 0;
    socket.on("data", (chunk) => {
      bytes += chunk.length;
    });
    socket.on("error", () => {});
    socket.once("close", () => resolve({ bytes }));
    socket.once("connect", () => {
      socket.write(oversizedPayload);
    });
  });
  assert.equal(oversizedOutcome.bytes, 0);

  // Subsequent valid clients continue working normally.
  assert.deepEqual((await rpc({ method: "system/health" })).result, { protocol: 1 });
});

test("stock-credsd rejects phantom and non-printable credential values on startup and refresh", async (t) => {
  const dir = await temporaryDirectory(t, "strands-credsd-values-");
  const refreshPath = join(dir, "tokens.json");

  for (const invalidValue of [
    "",
    "strands_box_0123456789abcdef",
    "token with space",
    "token\r\nX-Injected: 1",
    "token\nnext",
    "token_\u4e2d",
    "a".repeat(4097),
  ]) {
    await assert.rejects(
      startStockCredsd({
        socketPath: await credsdSocketPath(t),
        refreshPath,
        credentials: [
          {
            credential: "api_0",
            sourceId: "src-api",
            rotating: false,
            format: "bearer",
            initial: { version: "v1", value: invalidValue },
          },
        ],
      }),
      /Invalid stock-credsd credential entry/u,
    );
  }

  let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  const socketPath = await credsdSocketPath(t);
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => nowMs,
    credentials: [
      {
        credential: "api_rot",
        sourceId: "src-rot",
        format: "bearer",
        initial: {
          version: "v1",
          value: "initial_valid_token_value",
          expiresAt: "2026-12-01T01:00:00.000Z",
        },
      },
    ],
  });
  t.after(() => server.close());
  const rpc = credsdClient(socketPath);

  // Advance past initial expiry so only a valid refreshed token may be served.
  nowMs = Date.parse("2026-12-01T01:00:01.000Z");
  for (const badRefreshedValue of [
    "strands_box_deadbeef",
    "refreshed\r\nheader",
    "refreshed with space",
    "refreshed_\u4e2d",
  ]) {
    await writeFile(
      refreshPath,
      JSON.stringify({
        tokens: {
          "src-rot": {
            version: "v2",
            value: badRefreshedValue,
            expiresAt: "2026-12-01T02:00:00.000Z",
          },
        },
      }),
    );
    const reply = await rpc({ method: "credential/get", params: { credential: "api_rot" } });
    assert.equal(reply.result, undefined);
    assert.equal(
      (reply.error as { data?: { code?: string } } | undefined)?.data?.code,
      "REAUTH_REQUIRED",
    );
  }

  // A valid printable non-phantom refreshed value is served cleanly.
  await writeFile(
    refreshPath,
    JSON.stringify({
      tokens: {
        "src-rot": {
          version: "v2",
          value: "renewed_valid_token_value",
          expiresAt: "2026-12-01T02:00:00.000Z",
        },
      },
    }),
  );
  const validReply = await rpc({ method: "credential/get", params: { credential: "api_rot" } });
  assert.deepEqual(validReply.result, {
    material: {
      type: "access_token",
      token: "renewed_valid_token_value",
      token_type: "Bearer",
    },
    expires_at: "2026-12-01T01:00:31.000Z",
  });
});

test(
  "acceptStockControl aborts promptly during receipt polling and control accept without leaking handles",
  { timeout: 10_000 },
  async (t) => {
    const tls = await harnessTlsFixture(t);
    const sockDir = await socketDirectory(t, "box-abort-", { longest: "accept.sock" });
    const missingReceipt = join(sockDir, "missing-receipt.pem");

    // 1. Pre-aborted signal rejects immediately without creating the socket.
    const preAborted = new AbortController();
    preAborted.abort(new Error("already aborted"));
    const preSocketPath = join(sockDir, "pre.sock");
    await assert.rejects(
      acceptStockControl(tls.cert, {
        path: preSocketPath,
        receipt: tls.certPath,
        timeout: 60_000,
        signal: preAborted.signal,
      }),
      /already aborted/u,
    );
    await assert.rejects(access(preSocketPath), { code: "ENOENT" });

    // 2. Aborting during ENOENT receipt polling exits well under 1s.
    const receiptAbort = new AbortController();
    const receiptStart = performance.now();
    const receiptWait = acceptStockControl(
      tls.cert,
      join(sockDir, "r.sock"),
      missingReceipt,
      60_000,
      {
        signal: receiptAbort.signal,
      },
    );
    setTimeout(() => receiptAbort.abort(), 30);
    await assert.rejects(receiptWait, { name: "AbortError" });
    assert.ok(performance.now() - receiptStart < 1000);

    // 3. Aborting while listening for the launcher connection closes the server promptly.
    const acceptAbort = new AbortController();
    const acceptSocketPath = join(sockDir, "accept.sock");
    const acceptStart = performance.now();
    const acceptWait = acceptStockControl(tls.cert, {
      path: acceptSocketPath,
      receipt: tls.certPath,
      timeout: 60_000,
      signal: acceptAbort.signal,
    });
    // Wait briefly until the listener has bound the control socket.
    for (let i = 0; i < 40; i += 1) {
      try {
        await access(acceptSocketPath);
        break;
      } catch {
        await delay(10);
      }
    }
    acceptAbort.abort();
    await assert.rejects(acceptWait, { name: "AbortError" });
    assert.ok(performance.now() - acceptStart < 1000);
    await delay(30);
    await assert.rejects(access(acceptSocketPath), { code: "ENOENT" });

    // 4. Child process wired with SIGTERM -> AbortController (as outer.mjs does) exits cleanly
    // with status 0 and zero lingering handles during both receipt wait and control accept wait.
    for (const [phase, receiptPath, sockName] of [
      ["receipt", missingReceipt, "child-r.sock"],
      ["accept", tls.certPath, "child-a.sock"],
    ] as const) {
      const childSocketPath = join(sockDir, sockName);
      const script = `
        import { readFileSync } from "node:fs";
        import { acceptStockControl } from ${JSON.stringify(STOCK_LAUNCH_TRANSPORT_URL)};
        const shutdown = new AbortController();
        process.on("SIGTERM", () => shutdown.abort());
        const cert = readFileSync(${JSON.stringify(tls.certPath)});
        process.stdout.write("ready\\n");
        try {
          await acceptStockControl(cert, {
            path: ${JSON.stringify(childSocketPath)},
            receipt: ${JSON.stringify(receiptPath)},
            timeout: 60_000,
            signal: shutdown.signal,
          });
        } catch (error) {
          if (!shutdown.signal.aborted) {
            throw error;
          }
        }
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      t.after(() => {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      });
      await once(child.stdout, "data");
      if (phase === "accept") {
        for (let i = 0; i < 40; i += 1) {
          try {
            await access(childSocketPath);
            break;
          } catch {
            await delay(10);
          }
        }
      } else {
        await delay(20);
      }
      const killStart = performance.now();
      child.kill("SIGTERM");
      const [code, signal] = (await once(child, "exit")) as [number | null, NodeJS.Signals | null];
      assert.equal(code, 0, `phase=${phase} exited with code=${code} signal=${signal}`);
      assert.equal(signal, null);
      assert.ok(performance.now() - killStart < 1000, `phase=${phase} took too long to exit`);
    }
  },
);
