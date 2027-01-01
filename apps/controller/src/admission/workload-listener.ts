import { once } from "node:events";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { createServer } from "node:https";
import { TLSSocket } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import {
  DependencyUnavailableError,
  postgresAgentWorkloads,
  type PostgresPlatformState,
  type PostgresQueryClient,
} from "@openclaw-enterprise/occ";
import type { FastifyInstance } from "fastify";
import { OCC_SERVICE_KEY_HEADER } from "../auth/index.ts";
import { assignmentId, type AgentWorkloadSettings } from "../composition/agent-workload.ts";
import { AdmissionFailure } from "./admission-verifier.ts";
import { workloadCertificate, type WorkloadPeer } from "./workload-certificate.ts";
import { agentTokens, denied } from "./workload-token.ts";
import { loadWorkloadTrust, trustedPeer } from "./workload-trust.ts";

const agentRead = /^\/namespaces\/ns_[a-f0-9-]+\/agents\/agt_[a-f0-9-]+$/;
const retirement = /^\/workload-assignments\/([^/]+)\/retire$/;
const otherCredentials = [
  OCC_SERVICE_KEY_HEADER,
  "cookie",
  "proxy-authorization",
  "forwarded",
  "x-real-ip",
];

async function readForm(request: IncomingMessage) {
  if (
    request.headersDistinct["content-type"]?.length !== 1 ||
    request.headers["content-type"]?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded"
  ) {
    throw denied();
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > 16_384) {
      throw denied();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type WorkloadListener = Awaited<ReturnType<typeof createWorkloadListener>>;

export async function createWorkloadListener(
  config: AgentWorkloadSettings,
  db: PostgresQueryClient,
  state: PostgresPlatformState,
  installationId: string,
  host: string,
) {
  const { profile, listener } = config;
  if (!listener) {
    throw new Error("Missing Agent workload listener configuration.");
  }
  const { tlsDirectory, port } = listener;
  const authority = new URL(profile.origin).host;
  const registry = postgresAgentWorkloads(db, installationId);
  const tokens = agentTokens(config, installationId, state, registry);
  let trust = await loadWorkloadTrust(tlsDirectory);
  let validUntil = 0;
  const requests = new WeakSet<IncomingMessage>();
  const peers = new WeakMap<TLSSocket, WorkloadPeer>();
  const server = createServer({
    ...trust.context,
    requestCert: true,
    rejectUnauthorized: profile.requireBinding,
    handshakeTimeout: 5_000,
    headersTimeout: 5_000,
    requestTimeout: 5_000,
    keepAliveTimeout: 120_000,
  });
  server.on("secureConnection", (socket) => {
    try {
      const peer = workloadCertificate(socket, profile.trustDomain);
      if (peer && trustedPeer(trust, peer)) {
        peers.set(socket, peer);
      } else if (
        profile.requireBinding ||
        socket.isSessionReused() ||
        socket.getPeerCertificate().raw
      ) {
        // Only bearer mode accepts a full handshake without a client certificate.
        // Never treat an untrusted certificate as an anonymous connection.
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  function peerFor(request: IncomingMessage) {
    const { socket, headersDistinct } = request;
    if (
      !(socket instanceof TLSSocket) ||
      socket.isSessionReused() ||
      headersDistinct.host?.length !== 1 ||
      request.headers.host !== authority ||
      Object.keys(headersDistinct).some(
        (k) => otherCredentials.includes(k) || k.startsWith("x-forwarded-"),
      )
    ) {
      throw denied();
    }
    if (Date.now() >= validUntil) {
      throw new DependencyUnavailableError("Workload trust is unavailable.");
    }
    const peer = peers.get(socket);
    if (socket.getPeerCertificate().raw && !trustedPeer(trust, peer)) {
      throw denied();
    }
    return peer;
  }

  function verify(request: IncomingMessage) {
    const token = /^Bearer ([\w.-]+)$/i.exec(request.headers.authorization ?? "")?.[1];
    if (!requests.has(request) || !token || request.headersDistinct.authorization?.length !== 1) {
      throw denied();
    }
    return tokens.verify(token, trust, peerFor(request));
  }

  async function post(request: IncomingMessage, response: ServerResponse) {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("Pragma", "no-cache");
    response.setHeader("Content-Type", "application/json");
    try {
      const headers = request.headersDistinct;
      if (
        headers.authorization ||
        (headers["client-cert"]?.length ?? 0) > 1 ||
        headers["client-cert-chain"]
      ) {
        throw denied();
      }
      if (request.url === "/oauth/token") {
        const body = await readForm(request);
        const result = await tokens.exchange(
          body,
          trust,
          peerFor(request),
          headers["client-cert"]?.[0],
        );
        response.end(JSON.stringify(result));
        return;
      }
      const id = retirement.exec(request.url ?? "")?.[1];
      if (!id || !assignmentId.test(id)) {
        response.writeHead(404).end();
        return;
      }
      const provider = peerFor(request);
      if (!provider || headers["client-cert"] || !(await registry.retire(id, provider.spiffeId))) {
        throw denied();
      }
      response.writeHead(204).end();
    } catch (error) {
      if (!(error instanceof AdmissionFailure)) {
        response.writeHead(503).end(JSON.stringify({ error: "temporarily_unavailable" }));
      } else if (request.url === "/oauth/token") {
        response.writeHead(400).end(JSON.stringify({ error: "invalid_request" }));
      } else {
        response.writeHead(403).end();
      }
    }
  }

  function register(app: FastifyInstance, trackResponse: RequestListener) {
    server.on("request", trackResponse);
    server.on("request", (request, response) => {
      if (request.method === "POST") {
        void post(request, response);
      } else if (request.method === "GET" && agentRead.test(request.url ?? "")) {
        requests.add(request);
        app.routing(request, response);
      } else {
        response.writeHead(404).end();
      }
    });
    let refresh: NodeJS.Timeout | undefined;
    let loading = false;
    app.addHook("onReady", async () => {
      await once(server.listen(port, host), "listening");
      validUntil = Date.now() + 10_000;
      refresh = setInterval(() => {
        if (loading) {
          return;
        }
        loading = true;
        void loadWorkloadTrust(tlsDirectory)
          .then((next) => {
            if (!isDeepStrictEqual(next.context, trust.context)) {
              server.setSecureContext(next.context);
            }
            trust = next;
            validUntil = Date.now() + 10_000;
          })
          .catch(() => {
            validUntil = 0;
            app.log.warn({ event: "agent_workload.trust_unavailable" });
          })
          .finally(() => {
            loading = false;
          });
      }, 5_000).unref();
    });
    app.addHook("preClose", async () => {
      clearInterval(refresh);
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }
  return { register, owns: (request: IncomingMessage) => requests.has(request), verify };
}
