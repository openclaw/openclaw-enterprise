import { chmodSync, readFileSync, unlinkSync } from "node:fs";
import { createServer } from "node:net";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_REFRESH_BYTES = 64 * 1024;
const PROTOCOL_VERSION = 1;
// Box v0.3.3 keeps a credsd token until its expires_at (refreshing in the last fifth of the
// remaining time), so a rotating token is leased for at most this long. Box's next request after
// its refresh point asks the socket again and picks up a renewal already projected into the
// refresh file instead of holding a token the issuer may have revoked. This caps the reuse of one
// answer; it is not a deadline from renewal. The real expiry still decides REAUTH_REQUIRED.
const ROTATING_LEASE_MS = 30_000;

function validString(value, maxLen = 4096) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLen;
}

function validSecretValue(value) {
  return (
    typeof value === "string" && /^[!-~]{1,4096}$/u.test(value) && !value.startsWith("strands_box_")
  );
}

function validExpiry(value) {
  return validString(value, 64) && Number.isFinite(Date.parse(value));
}

function loadRefreshTokens(refreshPath) {
  let raw;
  try {
    const bytes = readFileSync(refreshPath);
    if (bytes.length > MAX_REFRESH_BYTES) {
      return {};
    }
    raw = JSON.parse(bytes.toString("utf8"));
  } catch {
    return {};
  }
  const tokens = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.tokens : undefined;
  return tokens && typeof tokens === "object" && !Array.isArray(tokens) ? tokens : {};
}

function resolveCurrentToken(entry, refreshPath, nowMs, rotations) {
  if (entry.rotating === false) {
    return entry.initial;
  }
  const { initial, sourceId } = entry;
  const rotation = rotations.get(sourceId);
  const initialExpiry = Date.parse(initial.expiresAt);
  const refreshTokens = refreshPath ? loadRefreshTokens(refreshPath) : undefined;
  const refreshed =
    refreshTokens && Object.hasOwn(refreshTokens, sourceId) ? refreshTokens[sourceId] : undefined;
  if (
    !refreshed ||
    typeof refreshed !== "object" ||
    Array.isArray(refreshed) ||
    !validString(refreshed.version, 256) ||
    !validSecretValue(refreshed.value) ||
    !validExpiry(refreshed.expiresAt)
  ) {
    return !rotation && initialExpiry > nowMs ? initial : undefined;
  }

  const expires = Date.parse(refreshed.expiresAt);
  if (!rotation && refreshed.version === initial.version && expires <= initialExpiry) {
    return initialExpiry > nowMs ? initial : undefined;
  }

  // Git and the draft API share a Source. Retire its previous version before
  // testing expiry, even if the first lookup of the replacement is already late.
  const previous = rotation?.version ?? initial.version;
  const retired = rotation?.retired ?? new Set();
  if (
    retired.has(refreshed.version) ||
    (rotation?.version === refreshed.version && expires < rotation.expires)
  ) {
    return undefined;
  }
  if (previous !== refreshed.version) {
    retired.add(previous);
  }
  rotations.set(sourceId, { version: refreshed.version, expires, retired });
  return expires > nowMs ? refreshed : undefined;
}

function leaseExpiry(expiresAt, nowMs) {
  const lease = nowMs + ROTATING_LEASE_MS;
  return Date.parse(expiresAt) <= lease ? expiresAt : new Date(lease).toISOString();
}

function rpcResult(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n";
}

function rpcError(id, code, message, domainCode) {
  return (
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: {
        code,
        message,
        ...(domainCode ? { data: { code: domainCode } } : {}),
      },
    }) + "\n"
  );
}

/**
 * In-Pod credsd JSON-RPC 2.0 Unix domain socket server for unmodified Box v0.3.3.
 * Serves fixed static direct API tokens (without expires_at so Box binds BoundSecret::Fixed)
 * and rotating access tokens (GitHub App installation and OAuth2), picking up renewed
 * rotating tokens from the Pod-owned refresh Secret without restarting Box.
 */
export async function startStockCredsd({
  socketPath = "/run/strands-box/credsd.sock",
  refreshPath = "/run/strands-refresh/tokens.json",
  credentials,
  now = () => Date.now(),
}) {
  if (!Array.isArray(credentials) || credentials.length === 0) {
    throw new Error("stock-credsd requires at least one credential");
  }
  const byName = new Map();
  const rotations = new Map();
  for (const entry of credentials) {
    const rotating = entry?.rotating !== false;
    if (
      !entry ||
      !validString(entry.credential, 128) ||
      !validString(entry.sourceId, 256) ||
      (entry.format !== "github_basic" && entry.format !== "bearer") ||
      (entry.rotating !== undefined && typeof entry.rotating !== "boolean") ||
      !entry.initial ||
      !validString(entry.initial.version, 256) ||
      !validSecretValue(entry.initial.value) ||
      (rotating ? !validExpiry(entry.initial.expiresAt) : entry.initial.expiresAt !== undefined) ||
      byName.has(entry.credential)
    ) {
      throw new Error("Invalid stock-credsd credential entry");
    }
    byName.set(entry.credential, { ...entry, rotating });
  }
  try {
    unlinkSync(socketPath);
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }

  function handleLine(line) {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, "Parse error");
    }
    const id = request?.id ?? null;
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string") {
      return rpcError(id, -32600, "Invalid Request");
    }
    if (request.method === "system/health") {
      return rpcResult(id, { protocol: PROTOCOL_VERSION });
    }
    if (request.method === "credential/list") {
      return rpcResult(id, {
        credentials: [...byName.keys()].map((credential) => ({
          credential,
          kind: "access_token",
        })),
      });
    }
    if (request.method === "credential/get") {
      const name = request.params?.credential;
      const entry = typeof name === "string" ? byName.get(name) : undefined;
      if (!entry) {
        return rpcError(id, -32000, "Credential not found", "CREDENTIAL_NOT_FOUND");
      }
      const nowMs = now();
      const current = resolveCurrentToken(entry, refreshPath, nowMs, rotations);
      if (!current) {
        return rpcError(id, -32000, "Credential expired", "REAUTH_REQUIRED");
      }
      const token =
        entry.format === "github_basic" ? `x-access-token:${current.value}` : current.value;
      return rpcResult(id, {
        material: { type: "access_token", token, token_type: "Bearer" },
        ...(entry.rotating ? { expires_at: leaseExpiry(current.expiresAt, nowMs) } : {}),
      });
    }
    return rpcError(id, -32601, "Method not found");
  }

  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      if (buffer.length + chunk.length > MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      let newline;
      while ((newline = buffer.indexOf(0x0a)) !== -1) {
        const line = buffer.subarray(0, newline).toString("utf8").trim();
        buffer = buffer.subarray(newline + 1);
        if (!line) {
          continue;
        }
        socket.write(handleLine(line));
      }
      buffer = buffer.length === 0 ? Buffer.alloc(0) : Buffer.from(buffer);
    });
    socket.on("error", () => socket.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(socketPath, 0o600);

  let closed = false;
  return {
    socketPath,
    close() {
      if (closed) {
        return;
      }
      closed = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
      try {
        unlinkSync(socketPath);
      } catch {
        // Ignore already-removed socket during shutdown.
      }
    },
  };
}
