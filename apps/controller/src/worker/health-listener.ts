import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, type Socket } from "node:net";

export interface WorkerHealthConfiguration {
  readonly host: string;
  readonly port: number;
}

export interface WorkerHealthTiming {
  readonly pollIntervalMs: number;
  readonly leaseDurationMs: number;
  readonly databaseTimeoutMs: number;
}

export interface WorkerHealthTracker {
  recordProgress(): void;
  recordHealthy(): void;
  markStopping(): void;
  isLive(): boolean;
  isReady(): boolean;
  readonly readinessMaxAgeMs: number;
  readonly livenessMaxAgeMs: number;
}

export interface RunningWorkerHealthListener {
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Parse and validate the worker's private HTTP probe listener environment.
 * Returns `undefined` when neither `OCC_WORKER_HEALTH_HOST` nor `OCC_WORKER_HEALTH_PORT`
 * is set so local and marker-only invocations stay unaffected.
 */
export function workerHealthConfiguration(
  environment: NodeJS.ProcessEnv,
  mode: string,
  metricsPort?: number,
): WorkerHealthConfiguration | undefined {
  const host = environment.OCC_WORKER_HEALTH_HOST;
  const rawPort = environment.OCC_WORKER_HEALTH_PORT;
  if (host === undefined && rawPort === undefined) {
    return undefined;
  }
  if (host === undefined || rawPort === undefined) {
    throw new Error("OCC_WORKER_HEALTH_HOST and OCC_WORKER_HEALTH_PORT must be set together.");
  }
  if (mode !== "development" && mode !== "production") {
    throw new Error("Worker health listener requires development or production mode.");
  }
  const port = Number(rawPort);
  if (
    !/^\d+$/.test(rawPort) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535 ||
    port === metricsPort
  ) {
    throw new Error("OCC_WORKER_HEALTH_PORT must be a distinct valid TCP port.");
  }
  if (isIP(host) === 0) {
    throw new Error("OCC_WORKER_HEALTH_HOST must be an explicit IP address.");
  }
  const canonicalHost =
    isIP(host) === 6 ? new URL(`http://[${host}]/`).hostname.slice(1, -1) : host;
  if (mode === "development" && host !== "127.0.0.1" && host !== "::1") {
    throw new Error("Development worker health listener requires loopback.");
  }
  if (
    mode === "production" &&
    (canonicalHost === "0.0.0.0" ||
      canonicalHost === "::" ||
      canonicalHost === "::1" ||
      /^127\./.test(canonicalHost) ||
      /^::ffff:/i.test(canonicalHost))
  ) {
    throw new Error(
      "Production worker health listener requires an explicit Pod interface address.",
    );
  }
  return { host, port };
}

/**
 * Track worker liveness (run-loop progress) and readiness (recent healthy database
 * and repository-broker observation) using the same freshness bounds as
 * `scripts/production-healthcheck.ts`, evaluated on a monotonic clock.
 */
export function createWorkerHealthTracker(
  timing: WorkerHealthTiming,
  clock: () => number = () => performance.now(),
): WorkerHealthTracker {
  const readinessMaxAgeMs = Math.max(
    15_000,
    timing.pollIntervalMs * 60,
    timing.leaseDurationMs * 3,
  );
  const livenessMaxAgeMs = Math.max(
    120_000,
    timing.pollIntervalMs * 240,
    timing.leaseDurationMs * 6,
    timing.databaseTimeoutMs * 2,
  );
  let lastProgressAt: number | undefined;
  let lastHealthyAt: number | undefined;
  let stopping = false;

  const isLive = (): boolean =>
    !stopping && lastProgressAt !== undefined && clock() - lastProgressAt <= livenessMaxAgeMs;

  const isReady = (): boolean =>
    isLive() && lastHealthyAt !== undefined && clock() - lastHealthyAt <= readinessMaxAgeMs;

  return {
    recordProgress() {
      if (!stopping) {
        lastProgressAt = clock();
      }
    },
    recordHealthy() {
      if (!stopping) {
        lastHealthyAt = clock();
      }
    },
    markStopping() {
      stopping = true;
    },
    isLive,
    isReady,
    readinessMaxAgeMs,
    livenessMaxAgeMs,
  };
}

const HEALTHZ_OK_BODY = Buffer.from('{"status":"ok"}');
const HEALTHZ_UNHEALTHY_BODY = Buffer.from('{"status":"unhealthy"}');
const READYZ_OK_BODY = Buffer.from('{"status":"ready"}');
const READYZ_NOT_READY_BODY = Buffer.from('{"status":"not_ready"}');

/**
 * Serve `/healthz` and `/readyz` for kubelet HTTP probes on the worker's Pod IP
 * without spawning a Node process per probe tick.
 */
export async function startWorkerHealthListener(
  tracker: Pick<WorkerHealthTracker, "isLive" | "isReady">,
  configuration: WorkerHealthConfiguration,
): Promise<RunningWorkerHealthListener> {
  const sockets = new WeakMap<
    Socket,
    {
      outstanding: number;
      closing: boolean;
      completions: Set<() => void>;
      closeTimer?: NodeJS.Timeout;
    }
  >();
  const socketState = (socket: Socket) => {
    let state = sockets.get(socket);
    if (state === undefined) {
      state = { outstanding: 0, closing: false, completions: new Set() };
      sockets.set(socket, state);
      const owned = state;
      socket.once("close", () => {
        owned.closing = true;
        clearTimeout(owned.closeTimer);
        for (const complete of owned.completions) {
          complete();
        }
      });
    }
    return state;
  };
  const beginClosing = (socket: Socket, state: ReturnType<typeof socketState>) => {
    state.closing = true;
    state.closeTimer = setTimeout(() => socket.destroy(), 1_000);
    state.closeTimer.unref();
  };
  const handleRequest = (
    request: IncomingMessage,
    response: ServerResponse,
    expectation?: "continue" | "unsupported",
  ) => {
    const socket = request.socket;
    const state = socketState(socket);
    if (state.closing || socket.destroyed) {
      socket.destroy();
      return;
    }

    const overflow = state.outstanding >= 16;
    state.outstanding++;
    const owned = state;
    let responseDone = false;
    const finishResponse = () => {
      if (responseDone) {
        return;
      }
      responseDone = true;
      owned.outstanding--;
      owned.completions.delete(finishResponse);
      response.off("finish", finishResponse);
      response.off("close", finishResponse);
    };
    owned.completions.add(finishResponse);
    response.once("finish", finishResponse);
    response.once("close", finishResponse);
    response.setHeader("Cache-Control", "no-store");

    const closeResponse = (status: number) => {
      beginClosing(socket, owned);
      response.writeHead(status, { Connection: "close", "Content-Length": "0" }).end();
    };
    if (overflow) {
      closeResponse(503);
      return;
    }
    if (
      request.httpVersionMajor === 1 &&
      request.httpVersionMinor === 1 &&
      request.headers.host === undefined
    ) {
      closeResponse(400);
      return;
    }
    if (expectation === "unsupported") {
      response.writeHead(417, { "Content-Length": "0" }).end();
      return;
    }
    if (expectation === "continue") {
      response.writeContinue();
    }
    if (request.url !== "/healthz" && request.url !== "/readyz") {
      response.writeHead(404, { "Content-Length": "0" }).end();
      return;
    }
    if (request.method !== "GET") {
      response.writeHead(405, { Allow: "GET", "Content-Length": "0" }).end();
      return;
    }
    let ok: boolean;
    let body: Buffer;
    if (request.url === "/healthz") {
      ok = tracker.isLive();
      body = ok ? HEALTHZ_OK_BODY : HEALTHZ_UNHEALTHY_BODY;
    } else {
      ok = tracker.isReady();
      body = ok ? READYZ_OK_BODY : READYZ_NOT_READY_BODY;
    }
    response
      .writeHead(ok ? 200 : 503, {
        "Content-Type": "application/json",
        "Content-Length": String(body.length),
      })
      .end(body);
  };

  const server = createServer(
    {
      requestTimeout: 5_000,
      headersTimeout: 5_000,
      connectionsCheckingInterval: 1_000,
      requireHostHeader: false,
    },
    handleRequest,
  );
  server.on("checkContinue", (request, response) => {
    handleRequest(request, response, "continue");
  });
  server.on("checkExpectation", (request, response) => {
    handleRequest(request, response, "unsupported");
  });
  server.on("connect", (_request, socket) => socket.destroy());
  server.on("upgrade", (_request, socket) => socket.destroy());
  server.on("clientError", (error: NodeJS.ErrnoException, connection) => {
    const socket = connection as Socket;
    const state = socketState(socket);
    if (state.closing || state.outstanding > 0 || !socket.writable) {
      socket.destroy();
      return;
    }
    beginClosing(socket, state);
    const status =
      error.code === "HPE_HEADER_OVERFLOW"
        ? "431 Request Header Fields Too Large"
        : error.code === "HPE_CHUNK_EXTENSIONS_OVERFLOW"
          ? "413 Payload Too Large"
          : error.code === "ERR_HTTP_REQUEST_TIMEOUT"
            ? "408 Request Timeout"
            : "400 Bad Request";
    socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  server.maxConnections = 16;
  server.keepAliveTimeout = 1_000;
  server.setTimeout(5_000, (socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    // The worker maps this message to WORKER_HEALTH_CONFIGURATION_INVALID; the address stays out of it.
    const refuse = (cause: unknown) =>
      reject(
        new Error(
          "The worker health listener could not bind OCC_WORKER_HEALTH_HOST and OCC_WORKER_HEALTH_PORT.",
          { cause },
        ),
      );
    server.once("error", refuse);
    server.listen(configuration.port, configuration.host, () => {
      server.off("error", refuse);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Worker health listener address unavailable.");
  }
  let closing: Promise<void> | undefined;
  return {
    url: `http://${isIP(configuration.host) === 6 ? `[${configuration.host}]` : configuration.host}:${address.port}`,
    close: () => {
      closing ??= new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
