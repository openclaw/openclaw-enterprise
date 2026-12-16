import { constants, randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener } from "node:http";
import { createServer } from "node:https";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import {
  DependencyUnavailableError,
  postgresAgentWorkloads,
  type PostgresQueryClient,
} from "@openclaw-enterprise/occ";
import type { FastifyInstance } from "fastify";
import { OCC_SERVICE_KEY_HEADER } from "../auth/index.ts";
import type { InstallationRuntimeDrivers } from "../composition/installation-config.ts";
import { AdmissionFailure, type AdmittedWorkload } from "./admission-verifier.ts";
import { workloadCertificate } from "./workload-certificate.ts";

const agentRead = /^\/namespaces\/ns_[a-f0-9-]+\/agents\/agt_[a-f0-9-]+$/;
const otherCredentials = new Set([
  "authorization",
  OCC_SERVICE_KEY_HEADER,
  "cookie",
  "proxy-authorization",
  "forwarded",
  "x-real-ip",
  "client-cert",
  "client-cert-chain",
  "x-client-cert",
  "ssl-client-cert",
  "x-ssl-client-cert",
]);

async function loadTls(directory: string) {
  const [key, cert, ca] = await Promise.all(
    ["tls.key", "tls.crt", "bundle.pem"].map((name) => readFile(join(directory, name), "utf8")),
  );
  const pem = /-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g;
  if (!key || !cert || !ca?.trim() || ca.replace(pem, "").trim()) {
    throw new Error("Invalid Agent workload TLS material.");
  }
  const roots = new Set<string>();
  for (const block of ca.match(pem) ?? []) {
    const root = new X509Certificate(block);
    if (!root.ca || !root.checkIssued(root) || !root.verify(root.publicKey)) {
      throw new Error("Agent workload trust bundle must contain CA roots only.");
    }
    roots.add(root.fingerprint256);
  }
  return {
    roots,
    context: {
      key,
      cert,
      ca,
      minVersion: "TLSv1.3" as const,
      secureOptions: constants.SSL_OP_NO_TICKET,
    },
  };
}

export type WorkloadListener = Awaited<ReturnType<typeof createWorkloadListener>>;

export async function createWorkloadListener(
  config: NonNullable<InstallationRuntimeDrivers["agentWorkload"]>,
  db: PostgresQueryClient,
  installationId: string,
  host: string,
) {
  const { profile, listener } = config;
  if (!listener) {
    throw new Error("Missing Agent workload listener configuration.");
  }
  const { tlsDirectory, port } = listener;
  let tls = await loadTls(tlsDirectory);
  const registry = postgresAgentWorkloads(db, config.driverId);
  const requests = new WeakSet<IncomingMessage>();
  const peers = new WeakMap<TLSSocket, ReturnType<typeof workloadCertificate>>();
  const server = createServer({
    ...tls.context,
    requestCert: true,
    rejectUnauthorized: true,
    handshakeTimeout: 5_000,
    headersTimeout: 5_000,
    requestTimeout: 5_000,
    keepAliveTimeout: 120_000,
  });
  server.on("secureConnection", (socket) => {
    peers.set(socket, workloadCertificate(socket, profile.trustDomain));
  });

  async function verify(request: IncomingMessage): Promise<AdmittedWorkload> {
    const denied = new AdmissionFailure(
      401,
      "UNAUTHENTICATED",
      "Agent workload authentication failed.",
    );
    const authority = request.headers.host;
    if (
      !requests.has(request) ||
      !(request.socket instanceof TLSSocket) ||
      request.headersDistinct.host?.length !== 1 ||
      (authority !== `${profile.host}:${profile.port}` &&
        !(profile.port === 443 && authority === profile.host)) ||
      Object.keys(request.headers).some(
        (name) => otherCredentials.has(name) || name.startsWith("x-forwarded-"),
      )
    ) {
      throw denied;
    }
    const peer = peers.get(request.socket);
    const valid = () =>
      peer && tls.roots.has(peer.root) && Date.now() >= peer.from && Date.now() < peer.until;
    if (!peer || !valid()) {
      throw denied;
    }
    const pair = await registry.assignment(peer.spiffeId, "active");
    if (!pair) {
      throw denied;
    }
    const live = await config.verifyExecution(pair);
    if (live === "unknown") {
      throw new DependencyUnavailableError("Agent pod verification is unavailable.");
    }
    if (
      live !== "verified" ||
      !isDeepStrictEqual(await registry.assignment(peer.spiffeId, "active"), pair) ||
      !valid()
    ) {
      throw denied;
    }
    const { agentId, principalId, namespaceId, revisionId, spiffeId, workloadUid, supervisorUid } =
      pair;
    return {
      method: "agent_workload",
      decisionId: randomUUID(),
      admittedScope: { installationId, namespaceId },
      externalIdentity: { issuer: `spiffe://${profile.trustDomain}`, subject: principalId },
      workload: { agentId, revisionId, spiffeId, workloadUid, supervisorUid },
    };
  }

  function register(app: FastifyInstance, trackResponse: RequestListener) {
    server.on("request", trackResponse);
    server.on("request", (request, response) => {
      if (request.method !== "GET" || !agentRead.test(request.url ?? "")) {
        response.writeHead(404).end();
        return;
      }
      requests.add(request);
      app.routing(request, response);
    });
    let refresh: NodeJS.Timeout | undefined;
    let loading = false;
    app.addHook("onReady", async () => {
      await once(server.listen(port, host), "listening");
      refresh = setInterval(() => {
        if (loading) {
          return;
        }
        loading = true;
        void loadTls(tlsDirectory)
          .then((next) => {
            if (!isDeepStrictEqual(next.context, tls.context)) {
              server.setSecureContext(next.context);
            }
            tls = next;
          })
          .catch(() => {
            tls.roots.clear();
            app.log.warn({ event: "agent_workload.tls_unavailable" });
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
