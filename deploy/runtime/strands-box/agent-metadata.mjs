import { execFile } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { lstatSync, statSync, unlinkSync } from "node:fs";
import { Agent, request } from "node:https";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { MAX_BUFFER, MAX_CHANNELS } from "./transport.mjs";

const exec = promisify(execFile);

// The SPIRE client reads the local Workload API. Its JSON contains private
// keys. Never log the child output (including execFile errors) or write it to disk.
async function svids(kind, args = []) {
  const path = ["/run/spiffe/spire-agent.sock", "/run/spiffe/socket"].find((name) =>
    statSync(name, { throwIfNoEntry: false })?.isSocket(),
  );
  if (!path) throw new Error("Workload API unavailable");
  const { stdout } = await exec(
    "/opt/oce/strands-box/spire-agent",
    ["api", "fetch", kind, "-output", "json", "-socketPath", path, ...args],
    { timeout: 6000, env: {}, maxBuffer: MAX_BUFFER },
  );
  const response = JSON.parse(stdout);
  // fetch jwt prints two messages: SVIDs followed by trust bundles.
  return (kind === "jwt" ? response[0] : response).svids;
}

function single(items) {
  if (items.length !== 1) throw new Error("Ambiguous workload credential");
  return items[0];
}

function credentials(svid) {
  const key = createPrivateKey({
    key: Buffer.from(svid.x509_svid_key, "base64"),
    type: "pkcs8",
    format: "der",
  });
  let der = Buffer.from(svid.x509_svid, "base64");
  let cert = "";
  while (der.length) {
    const next = new X509Certificate(der);
    cert += next.toString();
    der = der.subarray(next.raw.length);
  }
  return { cert, key: key.export({ type: "pkcs8", format: "pem" }) };
}

async function send(agent, url, headers, form) {
  const response = await new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        agent,
        method: form ? "POST" : "GET",
        headers,
        signal: AbortSignal.timeout(10000),
      },
      resolve,
    );
    req.on("error", reject);
    req.end(form);
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_BUFFER) throw new Error("Oversized OCC response");
    chunks.push(chunk);
  }
  return { status: response.statusCode, body: Buffer.concat(chunks) };
}

// The guest can request just one operation. All routing and identity inputs
// come from the deployment and the listener certificate pinned by OCE.
export function agentMetadata({ origin, trustDomain, requireBinding, namespaceId, agentId }, cert) {
  const uid = /^CN=([0-9a-f-]{36})$/u.exec(new X509Certificate(cert).subject)?.[1];
  if (!uid || new URL(origin).origin !== origin || !origin.startsWith("https://")) {
    throw new Error("Invalid OCC workload setup");
  }
  const endpoint = origin + "/oauth/token";
  const target =
    origin +
    "/namespaces/" +
    encodeURIComponent(namespaceId) +
    "/agents/" +
    encodeURIComponent(agentId);
  const audience = endpoint + "?assignment_id=" + uid;
  let session;
  let pending;
  let inFlight = 0;

  async function exchange() {
    const jwt = single(
      (await svids("jwt", ["-audience", audience])).filter(
        ({ spiffe_id }) =>
          spiffe_id.startsWith("spiffe://" + trustDomain + "/occ/") &&
          spiffe_id.endsWith("/pod/" + uid),
      ),
    );
    const tls = requireBinding
      ? credentials(single((await svids("x509")).filter((s) => s.spiffe_id === jwt.spiffe_id)))
      : {};
    const agent = new Agent({ ...tls, keepAlive: true, maxSockets: 1, maxCachedSessions: 0 });
    const form = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      subject_token: jwt.svid,
    });
    try {
      const start = Date.now();
      const result = await send(
        agent,
        endpoint,
        { "content-type": "application/x-www-form-urlencoded" },
        form.toString(),
      );
      if (result.status !== 200) throw new Error("OCC exchange denied");
      const { access_token, token_type, expires_in } = JSON.parse(result.body);
      if (
        token_type !== "Bearer" ||
        !access_token ||
        !Number.isInteger(expires_in) ||
        expires_in < 1 ||
        expires_in > 300
      ) {
        throw new Error("Invalid OCC token reply");
      }
      session?.agent.destroy();
      session = { agent, token: access_token, until: start + expires_in * 1000 };
      return session;
    } catch (error) {
      agent.destroy();
      throw error;
    }
  }

  const server = createServer({ maxHeaderSize: 4096, requestTimeout: 10000 }, async (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("connection", "close");
    if (
      req.method !== "GET" ||
      req.url !== "/agent" ||
      req.headers["transfer-encoding"] ||
      (req.headers["content-length"] && req.headers["content-length"] !== "0")
    ) {
      res.writeHead(404).end();
      return;
    }
    // A disconnected guest can free a socket slot before the OCC request finishes.
    if (inFlight >= MAX_CHANNELS) {
      res.writeHead(503).end();
      return;
    }
    inFlight++;
    let status = 503;
    let body = Buffer.alloc(0);
    try {
      const current =
        session && session.until > Date.now()
          ? session
          : await (pending ??= exchange().finally(() => {
              pending = undefined;
            }));
      const response = await send(current.agent, target, {
        authorization: "Bearer " + current.token,
      });
      // Never retry a denial with a fresh identity or follow redirects.
      if ([200, 401, 403, 404].includes(response.status)) {
        status = response.status;
        body = response.body;
      }
    } catch {
      // No credential or diagnostic output crosses the private channel.
    } finally {
      inFlight--;
    }
    res
      .writeHead(status, { "content-type": "application/json", "content-length": body.length })
      .end(body);
  });
  server.maxConnections = MAX_CHANNELS;
  server.maxRequestsPerSocket = 1;
  const socket = "/run/strands-metadata/agent.sock";
  const unavailable = () => console.error("Agent metadata socket unavailable.");
  server.on("error", unavailable);
  try {
    // Only this companion can write the emptyDir. A crash can leave its
    // socket behind until the Pod is removed.
    const previous = lstatSync(socket, { throwIfNoEntry: false });
    if (previous?.isSocket() && previous.uid === process.getuid()) unlinkSync(socket);
    server.listen(socket);
  } catch {
    unavailable();
  }
  return () => {
    server.close();
    server.closeAllConnections();
    session?.agent.destroy();
  };
}
