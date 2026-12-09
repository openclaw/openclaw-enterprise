import assert from "node:assert/strict";
import {
  GatewayClient,
  GatewayClientRequestError,
  isGatewayProtocolResponseError,
} from "@openclaw/gateway-client";
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  X509Certificate,
} from "node:crypto";
import { connect as connectTls } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";

async function readInput() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function connectGateway({ url, apiKey, extraHeaders = {}, native = {} }) {
  let resolveHello;
  let rejectHello;
  const connected = new Promise((resolve, reject) => {
    resolveHello = resolve;
    rejectHello = reject;
  });
  const client = new GatewayClient({
    url,
    clientName: "gateway-client",
    mode: "backend",
    role: "operator",
    scopes: [],
    deviceIdentity: null,
    ...native,
    ...(native.deviceIdentity
      ? {
          hostDeps: {
            loadOrCreateDeviceIdentity: () => undefined,
            loadDeviceAuthToken: () => null,
            storeDeviceAuthToken: () => {},
            clearDeviceAuthToken: () => {},
            logDebug: () => {},
            logError: () => {},
            signDevicePayload: (pem, payload) =>
              sign(null, Buffer.from(payload), pem).toString("base64url"),
            publicKeyRawBase64UrlFromPem: (pem) => createPublicKey(pem).export({ format: "jwk" }).x,
          },
        }
      : {}),
    edgeAuthHeaders: {
      ...(apiKey === undefined ? {} : { "x-api-key": apiKey }),
      ...extraHeaders,
    },
    onHelloOk: resolveHello,
    onConnectError: rejectHello,
  });
  const timer = setTimeout(() => rejectHello(new Error("gateway hello timed out")), 15_000);
  client.start();
  try {
    return { client, hello: await connected };
  } catch (error) {
    client.stop();
    await client.stopAndWait?.({ timeoutMs: 1_000 }).catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function certificate(url) {
  const endpoint = new URL(url);
  return await new Promise((resolve, reject) => {
    const socket = connectTls({
      host: endpoint.hostname,
      port: Number(endpoint.port || "443"),
      servername: endpoint.hostname,
      rejectUnauthorized: true,
    });
    const fail = (error) => {
      socket.destroy();
      reject(error);
    };
    socket.setTimeout(15_000, () => fail(new Error("TLS certificate probe timed out")));
    socket.once("error", fail);
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate(true);
      socket.end();
      if (!(peer.raw instanceof Buffer)) {
        reject(new Error("TLS certificate probe did not return a raw peer certificate"));
        return;
      }
      const parsed = new X509Certificate(peer.raw);
      resolve({ serialNumber: parsed.serialNumber, issuer: parsed.issuer });
    });
  });
}

async function modelTurn({ url, apiKey, expectedMarker, timeoutMs = 240_000 }) {
  const prompt = "What is the configured workspace marker? Reply with only that marker.";
  const sessionKey = `agent:main:workspace-proof-${randomUUID()}`;
  const signal = AbortSignal.timeout(timeoutMs);
  const { client, hello } = await connectGateway({ url, apiKey });
  try {
    if (hello.auth?.role !== "operator" || !hello.auth.scopes.includes("operator.admin")) {
      throw new Error("trusted-proxy gateway authentication did not grant operator.admin");
    }
    if (hello.auth.deviceToken !== undefined) {
      throw new Error("trusted-proxy gateway issued an unexpected device token");
    }
    await client.request(
      "chat.send",
      { sessionKey, idempotencyKey: randomUUID(), message: prompt },
      { signal, timeoutMs: 30_000 },
    );
    const pollIntervalMs = 300;
    while (!signal.aborted) {
      let history;
      try {
        history = await client.request(
          "chat.history",
          { sessionKey, limit: 20 },
          { signal, timeoutMs: 10_000 },
        );
      } catch (error) {
        if (
          !(error instanceof GatewayClientRequestError) ||
          !isGatewayProtocolResponseError(error) ||
          error.code !== "UNAVAILABLE" ||
          error.retryable !== true ||
          error.details?.method !== "chat.history"
        ) {
          throw error;
        }
        // Keep the sent turn and bound the timer so a large hint cannot turn into a 1 ms delay.
        const retryAfterMs = Number.isInteger(error.retryAfterMs)
          ? Math.min(error.retryAfterMs, 2_147_483_647)
          : 0;
        await delay(Math.max(pollIntervalMs, retryAfterMs), undefined, { signal });
        continue;
      }
      for (const message of history.messages ?? []) {
        if (message.role !== "assistant") {
          continue;
        }
        if (message.stopReason === "error") {
          throw new Error("the provider-backed native turn failed");
        }
        const content =
          typeof message.content === "string"
            ? message.content
            : (message.content ?? [])
                .filter((part) => part.type === "text")
                .map((part) => part.text)
                .join("\n");
        if (content.includes(expectedMarker)) {
          return { sessionKey, content, deviceTokenIssued: false };
        }
      }
      await delay(pollIntervalMs, undefined, { signal });
    }
    throw new Error("the fresh native session did not consume the workspace instruction");
  } finally {
    client.stop();
    await client.stopAndWait?.({ timeoutMs: 1_000 }).catch(() => undefined);
  }
}

async function requestGatewayHello({ onConnected = async (_client, hello) => hello, ...options }) {
  const { client, hello } = await connectGateway(options);
  try {
    return await onConnected(client, hello);
  } finally {
    client.stop();
    await client.stopAndWait?.({ timeoutMs: 1_000 }).catch(() => undefined);
  }
}

async function assertNativeNodeRouteAuthentication({
  url,
  apiKey,
  gatewayIdentity,
  gatewayIdentityHeader,
}) {
  // This fixture is mounted at /app/apps/controller/gateway-probe.mjs.
  const { createGatewayNodeEnrollment } = await import("./src/gateway/node-enrollment-client.ts");
  const enrollment = createGatewayNodeEnrollment(async () => apiKey);
  const nodeUrl = `${url}/node`;
  // Use the published client contract and an ephemeral Ed25519 identity. The
  // real native Gateway owns token issuance, signature verification and pairing.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPublicKey = publicKey.export({ format: "jwk" }).x;
  const deviceIdentity = {
    deviceId: createHash("sha256").update(Buffer.from(rawPublicKey, "base64url")).digest("hex"),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
  const native = {
    clientName: "node-host",
    mode: "node",
    role: "node",
    scopes: [],
    caps: ["file"],
    commands: [
      "file.fetch",
      "file.stat",
      "file.write",
      "file.create",
      "dir.list",
      "workspace.memory",
      "workspace.skills",
    ],
    deviceIdentity,
    hostDeps: {
      signDevicePayload: (pem, payload) =>
        sign(null, Buffer.from(payload), pem).toString("base64url"),
      publicKeyRawBase64UrlFromPem: (pem) => createPublicKey(pem).export({ format: "jwk" }).x,
    },
  };
  // Reaching native authentication without an API key proves the route policy
  // overrides Envoy's Gateway policy; forged headers must not grant its identity.
  for (const extraHeaders of [
    {},
    {
      [gatewayIdentityHeader]: gatewayIdentity,
      "x-api-key": apiKey,
      "x-openclaw-scopes": "operator.admin",
      "x-real-ip": "127.0.0.1",
      "x-forwarded-for": "127.0.0.1",
      forwarded: "for=127.0.0.1",
      "tailscale-user-login": "spoofed@example.test",
    },
  ]) {
    await assert.rejects(
      () => requestGatewayHello({ url: nodeUrl, extraHeaders, native }),
      (error) => {
        assert.ok(error instanceof GatewayClientRequestError);
        // The node route strips the required scope header, which native auth
        // checks before the user header, including when both were forged.
        assert.equal(error.details?.authReason, "trusted_proxy_missing_header_x-openclaw-scopes");
        return true;
      },
    );
  }
  const setup = await enrollment.createSetup(url, nodeUrl, AbortSignal.timeout(15_000));
  const payload = JSON.parse(Buffer.from(setup.setupCode, "base64url").toString("utf8"));
  assert.equal(payload.url, nodeUrl);
  assert.equal(typeof payload.bootstrapToken, "string");
  try {
    const hello = await requestGatewayHello({
      url: nodeUrl,
      native: { ...native, bootstrapToken: payload.bootstrapToken, preferBootstrapToken: true },
      onConnected: async (_client, hello) => {
        const receipt = await enrollment.observeSetup(
          url,
          setup.setupId,
          AbortSignal.timeout(15_000),
        );
        assert.equal(receipt?.deviceId, deviceIdentity.deviceId);
        // The Gateway confirms its local write asynchronously after hello.
        // Neither receipt status is itself evidence of node possession.
        assert.ok(["confirmed", "uncertain"].includes(receipt.delivery));
        assert.equal(
          await enrollment.isConnected(url, deviceIdentity.deviceId, AbortSignal.timeout(15_000)),
          false,
          "a bootstrap-authenticated session does not prove possession of the issued device token",
        );
        return hello;
      },
    });
    assert.equal(hello.auth?.role, "node");
    assert.deepEqual(hello.auth.scopes, []);
    assert.equal(typeof hello.auth.deviceToken, "string");
    // A connected node without streaming input creation cannot serve uploads.
    // Keep the same approved identity so only its live command surface changes.
    await requestGatewayHello({
      url: nodeUrl,
      native: {
        ...native,
        commands: native.commands.filter((command) => command !== "file.create"),
        deviceToken: hello.auth.deviceToken,
      },
      onConnected: async () => {
        await assert.rejects(
          enrollment.isConnected(url, deviceIdentity.deviceId, AbortSignal.timeout(15_000)),
          /missing required commands: file.create/,
          "Compute must not mark a node ready when attachment upload is unavailable",
        );
      },
    });
    const reconnected = await requestGatewayHello({
      url: nodeUrl,
      native: { ...native, deviceToken: hello.auth.deviceToken },
      onConnected: async (_client, hello) => {
        assert.equal(
          await enrollment.isConnected(url, deviceIdentity.deviceId, AbortSignal.timeout(15_000)),
          true,
          "the unchanged seven-command node proves possession by authenticating with its issued token",
        );
        return hello;
      },
    });
    assert.equal(reconnected.auth?.role, "node");
    assert.deepEqual(reconnected.auth.scopes, []);
    // Retirement must clear the fact; an earlier successful token connection
    // must not establish readiness for a node that is now disconnected.
    const retiredDeadline = Date.now() + 5_000;
    let retired = false;
    while (!retired && Date.now() < retiredDeadline) {
      retired = !(await enrollment.isConnected(
        url,
        deviceIdentity.deviceId,
        AbortSignal.timeout(5_000),
      ));
      if (!retired) {
        await delay(50);
      }
    }
    assert.equal(retired, true, "the retired token-authenticated session is no longer ready");
    await assert.rejects(
      () =>
        requestGatewayHello({
          url: nodeUrl,
          native: {
            ...native,
            clientName: "gateway-client",
            mode: "backend",
            role: "operator",
            scopes: ["operator.admin"],
            deviceToken: hello.auth.deviceToken,
          },
        }),
      GatewayClientRequestError,
    );
  } finally {
    await requestGatewayHello({
      url,
      apiKey,
      onConnected: (client) =>
        client.request(
          "device.pair.remove",
          { deviceId: deviceIdentity.deviceId },
          { timeoutMs: 15_000 },
        ),
    });
  }
}

function browserConnectionFailure(error) {
  const failure = { connected: false };
  if (!(error instanceof GatewayClientRequestError)) {
    return failure;
  }
  // Gateway replies arrive after the upgrade. Even HTTP-shaped details in a
  // reply cannot establish the status of the WebSocket handshake.
  const { authReason, reason, httpStatus } = error.details ?? {};
  if (isGatewayProtocolResponseError(error)) {
    if (authReason === "trusted_proxy_delegation_denied") {
      failure.authReason = authReason;
    }
  } else if (
    reason === "websocket-upgrade-rejected" &&
    Number.isInteger(httpStatus) &&
    httpStatus >= 100 &&
    httpStatus <= 599
  ) {
    failure.httpStatus = httpStatus;
  }
  return failure;
}

const input = await readInput();
let result;
switch (input.action) {
  case "browser-boundary": {
    // Never return raw errors. Upgrade messages can include the response body.
    let connection;
    try {
      connection = await connectGateway({
        ...input,
        native: { ...input.native, scopes: input.native?.scopes ?? ["operator.admin"] },
      });
    } catch (error) {
      result = browserConnectionFailure(error);
      break;
    }
    const { client, hello } = connection;
    result = {
      connected: true,
      scopes: hello.auth?.scopes,
      deviceTokenIssued: Boolean(hello.auth?.deviceToken),
    };
    try {
      if (input.readProfile) {
        const self = await client.request("users.self", {}, { timeoutMs: 15_000 });
        result.profileId = self?.profile?.id;
      }
    } catch {
      result.profileReadFailed = true;
    } finally {
      client.stop();
      await client.stopAndWait?.({ timeoutMs: 1_000 }).catch(() => undefined);
    }
    break;
  }
  case "sandbox-preview":
    result = await requestGatewayHello({
      ...input,
      onConnected: (client) =>
        client.request(
          "canvas.document.preview",
          {
            html: input.html,
          },
          { timeoutMs: 15_000 },
        ),
    });
    break;
  case "certificate":
    result = await certificate(input.url);
    break;
  case "hello": {
    const { client, hello } = await connectGateway(input);
    result = { auth: hello.auth };
    client.stop();
    await client.stopAndWait?.({ timeoutMs: 1_000 }).catch(() => undefined);
    break;
  }
  case "node-authentication":
    await assertNativeNodeRouteAuthentication(input);
    result = { ok: true };
    break;
  case "model-turn":
    result = await modelTurn(input);
    break;
  default:
    throw new Error(`unsupported gateway probe action: ${input.action}`);
}
process.stdout.write(`${JSON.stringify(result)}\n`);
