import assert from "node:assert/strict";
import { createHash, X509Certificate } from "node:crypto";
import { chmod, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TLSSocket } from "node:tls";

import { createWorkerLogEmitter, emitOccLogEvent } from "../../apps/controller/src/logging.ts";
import {
  isPermanentTlsErrorCode,
  loadAuditOtlpCollector,
  retryDelay,
} from "../../apps/controller/src/worker/audit-otlp-collector.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { captureLogs } from "../integration/common-logging-output.ts";

async function tempFixtureDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "occ-audit-otlp-conf-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startLoopbackCollector(t: TestContext) {
  const dir = await tempFixtureDir(t);
  const { cert, key, certPath } = await selfSigned(dir, { subjectAltName: "DNS:localhost" });
  const tokenFile = join(dir, "token");
  const initialToken = "synthetic-conformance-bearer-token-1";
  await writeFile(tokenFile, `${initialToken}\n`, { mode: 0o600 });

  let handler: (request: IncomingMessage, response: ServerResponse, body: string) => void = (
    _req,
    response,
  ) => {
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  };
  let onSecureConnection: ((socket: import("node:tls").TLSSocket) => void) | undefined;
  const requests: { authorization: string | undefined; body: string }[] = [];

  const server = createServer({ cert, key }, (request, response) => {
    request.setEncoding("utf8");
    let body = "";
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ authorization: request.headers.authorization, body });
      handler(request, response, body);
    });
  });
  server.on("secureConnection", (socket) => {
    onSecureConnection?.(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `https://localhost:${address.port}/v1/logs`;
  const pin = new X509Certificate(cert).fingerprint256.replaceAll(":", "").toLowerCase();
  const env = {
    OCC_AUDIT_OTLP_ENDPOINT: endpoint,
    OCC_AUDIT_OTLP_CERT_SHA256: pin,
    OCC_AUDIT_OTLP_TOKEN_FILE: tokenFile,
    OCC_AUDIT_OTLP_CA_FILE: certPath,
  };

  return {
    dir,
    cert,
    key,
    certPath,
    tokenFile,
    initialToken,
    endpoint,
    pin,
    env,
    requests,
    setHandler(next: typeof handler) {
      handler = next;
    },
    setOnSecureConnection(next: typeof onSecureConnection) {
      onSecureConnection = next;
    },
  };
}

test("loadAuditOtlpCollector validates endpoints, pins, partial config, token files, and CA bundles", async (t) => {
  const fixture = await startLoopbackCollector(t);

  // Unset configuration disables export cleanly.
  assert.equal(await loadAuditOtlpCollector({}, "development"), undefined);
  assert.equal(await loadAuditOtlpCollector({}, "production"), undefined);

  // Partial env configuration without endpoint must fail closed rather than silently disabling export.
  for (const partial of [
    { OCC_AUDIT_OTLP_CERT_SHA256: fixture.pin },
    { OCC_AUDIT_OTLP_TOKEN_FILE: fixture.tokenFile },
    { OCC_AUDIT_OTLP_CA_FILE: fixture.certPath },
  ]) {
    await assert.rejects(loadAuditOtlpCollector(partial, "production"), {
      message: /^OCC_AUDIT_OTLP_ENDPOINT requires/,
    });
  }

  // Invalid endpoints (non-HTTPS, explicit :443, query/fragment, IP literal, .localhost, single-label, uppercase).
  for (const endpoint of [
    "",
    "http://collector.example.com/v1/logs",
    "https://collector.example.com:443/v1/logs",
    "https://collector.example.com/v1/logs?foo=1",
    "https://collector.example.com/v1/logs?",
    "https://collector.example.com/v1/logs#",
    "https://collector.example.com/v2/logs",
    "https://collector.example.com:0/v1/logs",
    "https://127.0.0.1/v1/logs",
    "https://[::1]/v1/logs",
    "https://collector.localhost/v1/logs",
    "https://singlelabel/v1/logs",
    "https://COLLECTOR.example.com/v1/logs",
  ]) {
    await assert.rejects(
      loadAuditOtlpCollector({ ...fixture.env, OCC_AUDIT_OTLP_ENDPOINT: endpoint }, "development"),
      { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
    );
  }

  // Loopback localhost is forbidden in production.
  await assert.rejects(loadAuditOtlpCollector(fixture.env, "production"), {
    message: /^OCC_AUDIT_OTLP_ENDPOINT requires/,
  });

  // Valid production DNS endpoint loads and hashes endpoint + "\n" + pin.
  const prodEndpoint = "https://collector.example.com/v1/logs";
  const prodCollector = await loadAuditOtlpCollector(
    { ...fixture.env, OCC_AUDIT_OTLP_ENDPOINT: prodEndpoint },
    "production",
  );
  assert.ok(prodCollector);
  assert.equal(
    prodCollector.destinationId,
    createHash("sha256").update(`${prodEndpoint}\n${fixture.pin}`).digest("hex"),
  );

  // Invalid leaf pins are rejected.
  for (const badPin of ["", "a".repeat(63), "A".repeat(64), "z".repeat(64), undefined]) {
    await assert.rejects(
      loadAuditOtlpCollector({ ...fixture.env, OCC_AUDIT_OTLP_CERT_SHA256: badPin }, "development"),
      { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
    );
  }

  // Relative, missing, oversized (>8 KiB), or invalid-character token files are rejected.
  await assert.rejects(
    loadAuditOtlpCollector(
      { ...fixture.env, OCC_AUDIT_OTLP_TOKEN_FILE: "relative/token" },
      "development",
    ),
    { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
  );
  await assert.rejects(
    loadAuditOtlpCollector(
      { ...fixture.env, OCC_AUDIT_OTLP_TOKEN_FILE: join(fixture.dir, "missing-token") },
      "development",
    ),
    { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
  );
  const oversizedToken = join(fixture.dir, "oversized-token");
  await writeFile(oversizedToken, "a".repeat(8_193), { mode: 0o600 });
  await assert.rejects(
    loadAuditOtlpCollector(
      { ...fixture.env, OCC_AUDIT_OTLP_TOKEN_FILE: oversizedToken },
      "development",
    ),
    { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
  );
  const badCharsToken = join(fixture.dir, "bad-chars-token");
  await writeFile(badCharsToken, "bad token with spaces", { mode: 0o600 });
  await assert.rejects(
    loadAuditOtlpCollector(
      { ...fixture.env, OCC_AUDIT_OTLP_TOKEN_FILE: badCharsToken },
      "development",
    ),
    { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
  );

  // Relative CA path or a CA bundle containing private key material must be rejected.
  await assert.rejects(
    loadAuditOtlpCollector(
      { ...fixture.env, OCC_AUDIT_OTLP_CA_FILE: "relative/ca.pem" },
      "development",
    ),
    { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
  );
  const keyInCa = join(fixture.dir, "key-in-ca.pem");
  await writeFile(keyInCa, `${fixture.cert}\n${fixture.key}\n`, { mode: 0o600 });
  await assert.rejects(
    loadAuditOtlpCollector({ ...fixture.env, OCC_AUDIT_OTLP_CA_FILE: keyInCa }, "development"),
    { message: /^OCC_AUDIT_OTLP_ENDPOINT requires/ },
  );
});

test("audit-otlp-collector classifies HTTP responses, Retry-After overflows, and TLS error codes accurately", async (t) => {
  const fixture = await startLoopbackCollector(t);
  const collector = await loadAuditOtlpCollector(fixture.env, "development", {
    connectTimeoutMs: 2_000,
    sendTimeoutMs: 2_000,
  });
  assert.ok(collector);

  const ids = ["aud_1", "aud_2"];
  const sendBatch = (signal = new AbortController().signal) =>
    collector.send(
      async () => ({
        status: "ready",
        body: JSON.stringify({ resourceLogs: [] }),
        count: ids.length,
        ids,
      }),
      signal,
    );

  // 200 OK empty object -> accepted.
  fixture.setHandler((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  assert.deepEqual(await sendBatch(), { status: "accepted", ids });

  // 200 OK with partialSuccess: null -> accepted.
  fixture.setHandler((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end('{"partialSuccess":null}');
  });
  assert.deepEqual(await sendBatch(), { status: "accepted", ids });

  // 200 OK with zero rejected records and warning text -> accepted with warning.
  fixture.setHandler((_req, res) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end('{"partialSuccess":{"rejectedLogRecords":"0","errorMessage":"notice"}}');
  });
  assert.deepEqual(await sendBatch(), { status: "accepted", warning: true, ids });

  // 200 OK with partial rejection -> rejected (partial, no replay).
  fixture.setHandler((_req, res) => {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end('{"partialSuccess":{"rejectedLogRecords":1}}');
  });
  assert.deepEqual(await sendBatch(), { status: "rejected", count: 1, reason: "partial", ids });

  // 200 OK with empty, malformed, non-object JSON, non-JSON media type, or >16 KiB -> unconfirmed (NEVER retry!).
  const unconfirmedCases: readonly { contentType: string; body: string }[] = [
    { contentType: "application/json", body: "" },
    { contentType: "application/json", body: "{not-json" },
    { contentType: "application/json", body: "[]" },
    { contentType: "application/json", body: '"string"' },
    { contentType: "application/json", body: `{"pad":"${"x".repeat(17_000)}"}` },
    { contentType: "text/plain", body: "{}" },
  ];
  for (const { contentType, body } of unconfirmedCases) {
    fixture.setHandler((_req, res) => {
      res.writeHead(200, { "content-type": contentType }).end(body);
    });
    assert.deepEqual(await sendBatch(), {
      status: "rejected",
      count: 0,
      reason: "unconfirmed",
      ids,
    });
  }

  // 200 OK where stream resets mid-body -> retry (ambiguous).
  fixture.setHandler((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "100" });
    res.write('{"partial');
    res.socket?.destroy();
  });
  assert.deepEqual(await sendBatch(), { status: "retry", ambiguous: true, ids });

  // An unsolicited protocol switch leaves the batch unconfirmed. Do not replay it.
  fixture.setHandler((_req, res) => {
    res.writeHead(101, { connection: "Upgrade", upgrade: "unexpected" }).end();
  });
  assert.deepEqual(await sendBatch(), { status: "rejected", count: 0, reason: "unconfirmed", ids });

  // Permanent 4xx and 500 responses.
  for (const status of [400, 401, 403, 500]) {
    fixture.setHandler((_req, res) => {
      res.writeHead(status).end();
    });
    assert.deepEqual(await sendBatch(), {
      status: "rejected",
      count: ids.length,
      reason: "permanent",
      ids,
    });
  }

  // Retryable 429/503 (non-ambiguous) and 502/504 (ambiguous) with huge Retry-After overflow clamped to 300_000.
  for (const status of [429, 503]) {
    fixture.setHandler((_req, res) => {
      res.writeHead(status, { "retry-after": "9".repeat(400) }).end();
    });
    assert.deepEqual(await sendBatch(), {
      status: "retry",
      ambiguous: false,
      delayMs: 300_000,
      ids,
    });
  }
  for (const status of [502, 504]) {
    fixture.setHandler((_req, res) => {
      res.writeHead(status, { "retry-after": "7" }).end();
    });
    assert.deepEqual(await sendBatch(), {
      status: "retry",
      ambiguous: true,
      delayMs: 7_000,
      ids,
    });
  }

  // Retry-After unit edge cases.
  assert.equal(retryDelay(undefined), 0);
  assert.equal(retryDelay("00000000000"), 0);
  assert.equal(retryDelay("1000000000"), 300_000);
  assert.equal(retryDelay("9".repeat(500)), 300_000);
  assert.equal(retryDelay("not-a-date"), 0);
  assert.equal(retryDelay(new Date(Date.now() - 60_000).toUTCString()), 0);

  // TLS error code classification: handshake timeout must stay retryable, cert failures permanent.
  assert.equal(isPermanentTlsErrorCode("ERR_TLS_HANDSHAKE_TIMEOUT"), false);
  assert.equal(isPermanentTlsErrorCode("ECONNRESET"), false);
  assert.equal(isPermanentTlsErrorCode("ERR_TLS_CERT_ALTNAME_INVALID"), true);
  assert.equal(isPermanentTlsErrorCode("CERT_HAS_EXPIRED"), true);
  assert.equal(isPermanentTlsErrorCode("DEPTH_ZERO_SELF_SIGNED_CERT"), true);
  assert.equal(isPermanentTlsErrorCode("SELF_SIGNED_CERT_IN_CHAIN"), true);
  assert.equal(isPermanentTlsErrorCode("UNABLE_TO_VERIFY_LEAF_SIGNATURE"), true);
  assert.equal(isPermanentTlsErrorCode("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), true);
});

test("audit-otlp-collector hot-reloads rotated bearer tokens, fails closed on unreadable tokens, and defers pre-write aborts", async (t) => {
  const fixture = await startLoopbackCollector(t);
  const collector = await loadAuditOtlpCollector(fixture.env, "development");
  assert.ok(collector);

  fixture.setHandler((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });

  const ids = ["aud_1"];
  const ready = async () => ({
    status: "ready" as const,
    body: JSON.stringify({ resourceLogs: [] }),
    count: 1,
    ids,
  });

  // Initial request uses startup token.
  assert.deepEqual(await collector.send(ready, new AbortController().signal), {
    status: "accepted",
    ids,
  });
  assert.equal(fixture.requests.at(-1)?.authorization, `Bearer ${fixture.initialToken}`);

  // Rotating token file on disk takes effect on the next send without reloading the collector,
  // including equal-length same-tick overwrites (no stat-cache race).
  const rotatedToken = "synthetic-conformance-bearer-token-2";
  await writeFile(fixture.tokenFile, `${rotatedToken}\n`, { mode: 0o600 });
  assert.deepEqual(await collector.send(ready, new AbortController().signal), {
    status: "accepted",
    ids,
  });
  assert.equal(fixture.requests.at(-1)?.authorization, `Bearer ${rotatedToken}`);

  const equalLengthRotated = "synthetic-conformance-bearer-token-3";
  assert.equal(equalLengthRotated.length, rotatedToken.length);
  await writeFile(fixture.tokenFile, `${equalLengthRotated}\n`, { mode: 0o600 });
  assert.deepEqual(await collector.send(ready, new AbortController().signal), {
    status: "accepted",
    ids,
  });
  assert.equal(fixture.requests.at(-1)?.authorization, `Bearer ${equalLengthRotated}`);

  // Temporarily missing or invalid token file fails closed BEFORE prepare() runs
  // (so sending = true is never committed in PostgreSQL) and sends no HTTP request.
  const countBeforeBadToken = fixture.requests.length;
  let prepareCalledWithBadToken = false;
  await unlink(fixture.tokenFile);
  assert.deepEqual(
    await collector.send(async () => {
      prepareCalledWithBadToken = true;
      return ready();
    }, new AbortController().signal),
    {
      status: "retry",
      ambiguous: false,
    },
  );
  assert.equal(prepareCalledWithBadToken, false);
  assert.equal(fixture.requests.length, countBeforeBadToken);

  // Restoring a valid token recovers immediately.
  await writeFile(fixture.tokenFile, equalLengthRotated, { mode: 0o600 });

  // Pre-write shutdown abort during prepare() returns deferred without writing bytes.
  const countBeforeAbort = fixture.requests.length;
  const abortController = new AbortController();
  const deferredAbort = await collector.send(async () => {
    abortController.abort();
    return ready();
  }, abortController.signal);
  assert.deepEqual(deferredAbort, { status: "deferred", ids });
  assert.equal(fixture.requests.length, countBeforeAbort);

  // Simulate a pause after preparation on a live TLS connection. Even if one clock
  // fails to advance, return both sets of IDs for release without sending a request.
  const skippedIds = ["aud_2"];
  for (const clock of [performance, Date]) {
    const now = clock.now.bind(clock);
    let elapsed = 0;
    const time = t.mock.method(clock, "now", () => now() + elapsed);
    try {
      const stale = await collector.send(async () => {
        const payload = await ready();
        elapsed = 30_000;
        return { ...payload, skippedIds };
      }, new AbortController().signal);
      assert.deepEqual(stale, { status: "deferred", ids, skippedIds });
      assert.equal(fixture.requests.length, countBeforeAbort);
    } finally {
      time.mock.restore();
    }
  }

  // Pre-prepare peer TLS disconnect defers immediately without invoking prepare().
  const countBeforeEarlyDisconnect = fixture.requests.length;
  let prepareCalledAfterEarlyDisconnect = false;
  fixture.setOnSecureConnection((socket) => {
    socket.destroy();
  });
  const earlyDeferred = await collector.send(async () => {
    prepareCalledAfterEarlyDisconnect = true;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return ready();
  }, new AbortController().signal);
  fixture.setOnSecureConnection(undefined);
  assert.equal(earlyDeferred.status, "deferred");
  assert.equal(fixture.requests.length, countBeforeEarlyDisconnect);
  // Whether FIN arrived before or during prepare(), no bytes were written and no crash occurred.
  if (!prepareCalledAfterEarlyDisconnect) {
    assert.deepEqual(earlyDeferred, { status: "deferred" });
  } else {
    assert.deepEqual(earlyDeferred, { status: "deferred", ids });
  }

  // Mid-prepare peer TLS disconnect (server closes AFTER prepare() begins) returns deferred with ids.
  const countBeforeDisconnect = fixture.requests.length;
  let serverSocket: TLSSocket | undefined;
  fixture.setOnSecureConnection((socket) => {
    serverSocket = socket;
  });
  const deferredDisconnect = await collector.send(async () => {
    assert.ok(serverSocket);
    await new Promise<void>((resolve) => {
      serverSocket!.once("close", resolve);
      serverSocket!.destroy();
    });
    // Allow TCP RST/FIN delivery on loopback before prepare finishes.
    await new Promise((resolve) => setTimeout(resolve, 25));
    return ready();
  }, new AbortController().signal);
  fixture.setOnSecureConnection(undefined);
  assert.deepEqual(deferredDisconnect, { status: "deferred", ids });
  assert.equal(fixture.requests.length, countBeforeDisconnect);
});

test("audit.otlp_health log sanitizer allows only vetted telemetry fields and strips unexpected values", () => {
  const { logger, lines } = captureLogs("occ-worker", "info");
  const emit = createWorkerLogEmitter(logger);

  emit({
    event: "audit.otlp_health",
    backlog: 5,
    lagSeconds: 12,
    overloadedWrites: 1,
    failedRequests: 2,
    rejectedEvents: 3,
    unconfirmedEvents: 4,
    latestAcceptance: "2026-12-10T12:34:56.789Z",
    secretToken: "must-not-appear",
    errorMessage: "raw collector response",
    details: { nested: true },
  });

  emitOccLogEvent(logger, {
    event: "audit.otlp_health",
    code: "AUDIT_OTLP_PARTIAL_REJECTION",
    backlog: -1,
    lagSeconds: 1.5,
    latestAcceptance: "not-an-iso-timestamp",
    rawDetail: "must-not-appear",
  });

  assert.equal(lines.length, 2);
  const [summary, warning] = lines;
  assert.ok(summary && warning);
  assert.equal(summary.severity, "INFO");
  assert.equal(summary.event, "audit.otlp_health");
  assert.equal(summary.backlog, 5);
  assert.equal(summary.lagSeconds, 12);
  assert.equal(summary.overloadedWrites, 1);
  assert.equal(summary.failedRequests, 2);
  assert.equal(summary.rejectedEvents, 3);
  assert.equal(summary.unconfirmedEvents, 4);
  assert.equal(summary.latestAcceptance, "2026-12-10T12:34:56.789Z");
  assert.equal("secretToken" in summary, false);
  assert.equal("errorMessage" in summary, false);
  assert.equal("details" in summary, false);

  assert.equal(warning.severity, "WARN");
  assert.equal(warning.event, "audit.otlp_health");
  assert.equal(warning.code, "AUDIT_OTLP_PARTIAL_REJECTION");
  assert.equal("backlog" in warning, false);
  assert.equal("lagSeconds" in warning, false);
  assert.equal("latestAcceptance" in warning, false);
  assert.equal("rawDetail" in warning, false);
});
