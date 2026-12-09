import {
  GatewayClient,
  type GatewayClientOptions,
  GatewayClientRequestError,
  type GatewayClientRequestOptions,
} from "@openclaw/gateway-client";

export type GatewayHello = Parameters<NonNullable<GatewayClientOptions["onHelloOk"]>>[0];

// A connection keeps what its handshake established: the key Envoy accepted, the granted
// scopes, the announced roster and the Gateway Pod. These bounds cap how long new requests
// rely on that handshake and how long quiet Agents retain sockets.
const CONNECTION_LIFETIME_MS = 30_000;
const CONNECTION_IDLE_TIMEOUT_MS = 15_000;
const MAX_SHARED_CONNECTIONS = 64;
const STOP_TIMEOUT_MS = 1_000;

/** Requests for the same Agent share a connection only when version, URL and key match. */
export interface WorkspaceFilesConnectionTarget {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly url: string;
  readonly apiKey: string;
}

export interface WorkspaceFilesConnection {
  /** Settles with the handshake that authenticated this connection. */
  readonly hello: Promise<GatewayHello>;
  /** True when acquired from an already-established retained connection. */
  readonly reused: boolean;
  request(method: string, params: unknown, options: GatewayClientRequestOptions): Promise<unknown>;
  /** Every acquired connection must be released exactly when its request ends. */
  release(): void;
}

export interface WorkspaceFilesAcquireOptions {
  /** When false, a mismatching active slot is left intact and a one-shot connection is used. */
  readonly allowReplace?: boolean;
}

export interface WorkspaceFilesConnections {
  acquire(
    target: WorkspaceFilesConnectionTarget,
    options?: WorkspaceFilesAcquireOptions,
  ): WorkspaceFilesConnection;
  /** Close every connection, including those still serving requests. */
  close(): Promise<void>;
}

interface SharedConnection {
  readonly slotKey: string;
  readonly revisionId: string;
  readonly url: string;
  readonly apiKey: string;
  readonly client: GatewayClient;
  readonly hello: Promise<GatewayHello>;
  readonly rejectHello: (error: Error) => void;
  readonly expiresAt: number;
  idleUntil: number;
  readonly expiryTimer: NodeJS.Timeout;
  idleTimer: NodeJS.Timeout | undefined;
  requests: number;
  established: boolean;
  retired: boolean;
  stopped: Promise<void> | undefined;
}

/**
 * Share one authenticated Gateway connection among the workspace file requests for one
 * AgentRevision, endpoint and service key, for a bounded lifetime and idle window.
 */
export function createWorkspaceFilesConnections(): WorkspaceFilesConnections {
  // Maintained in LRU order: acquired entries move to the tail.
  const shared = new Map<string, SharedConnection>();
  // Also tracks retired connections until their stop finishes.
  const open = new Set<SharedConnection>();
  let closed = false;

  const stop = (connection: SharedConnection): Promise<void> => {
    clearTimeout(connection.expiryTimer);
    clearTimeout(connection.idleTimer);
    connection.idleTimer = undefined;
    if (connection.stopped !== undefined) {
      return connection.stopped;
    }
    connection.rejectHello(new Error("workspace file gateway connection closed"));
    connection.stopped = connection.client
      .stopAndWait({ timeoutMs: STOP_TIMEOUT_MS })
      .catch(() => undefined)
      .finally(() => {
        open.delete(connection);
      });
    return connection.stopped;
  };

  const withdraw = (connection: SharedConnection): void => {
    clearTimeout(connection.expiryTimer);
    clearTimeout(connection.idleTimer);
    connection.idleTimer = undefined;
    if (shared.get(connection.slotKey) === connection) {
      shared.delete(connection.slotKey);
    }
    connection.retired = true;
  };

  // Offer the connection to no further request; those already on it finish first.
  const retire = (connection: SharedConnection): void => {
    withdraw(connection);
    if (connection.requests === 0) {
      void stop(connection);
    }
  };

  // The connection can serve nothing more. Stopping also cancels the client's own reconnect.
  const discard = (connection: SharedConnection): void => {
    withdraw(connection);
    void stop(connection);
  };

  const connect = (target: WorkspaceFilesConnectionTarget, slotKey: string): SharedConnection => {
    let resolveHello!: (hello: GatewayHello) => void;
    let rejectHello!: (error: Error) => void;
    const hello = new Promise<GatewayHello>((resolve, reject) => {
      resolveHello = resolve;
      rejectHello = reject;
    });
    // Each request observes a failed handshake itself; none may be waiting when it fails.
    hello.catch(() => undefined);
    const connection: SharedConnection = {
      slotKey,
      revisionId: target.revisionId,
      url: target.url,
      apiKey: target.apiKey,
      hello,
      rejectHello,
      expiresAt: Date.now() + CONNECTION_LIFETIME_MS,
      idleUntil: Number.POSITIVE_INFINITY,
      requests: 0,
      established: false,
      retired: false,
      client: new GatewayClient({
        url: target.url,
        clientName: "gateway-client",
        mode: "backend",
        role: "operator",
        deviceIdentity: null,
        scopes: [],
        edgeAuthHeaders: { "x-api-key": target.apiKey },
        onHelloOk: (accepted) => {
          connection.established = true;
          resolveHello(accepted);
        },
        onConnectError: (error) => {
          rejectHello(error instanceof Error ? error : new Error(String(error)));
          discard(connection);
        },
        // A closed socket is offered to no further request. Before the handshake the client
        // retries by itself for the requests already waiting, within their deadlines.
        onClose: () => (connection.established ? discard : retire)(connection),
      }),
      expiryTimer: setTimeout(() => retire(connection), CONNECTION_LIFETIME_MS),
      idleTimer: undefined,
      stopped: undefined,
    };
    connection.expiryTimer.unref?.();
    open.add(connection);
    try {
      connection.client.start();
    } catch (error) {
      rejectHello(error instanceof Error ? error : new Error(String(error)));
      discard(connection);
    }
    return connection;
  };

  const evictIfFull = (): void => {
    if (shared.size < MAX_SHARED_CONNECTIONS) {
      return;
    }
    // Prefer retiring the oldest idle connection before an actively used one.
    let candidate: SharedConnection | undefined;
    for (const entry of shared.values()) {
      if (entry.requests === 0) {
        candidate = entry;
        break;
      }
      candidate ??= entry;
    }
    if (candidate !== undefined) {
      retire(candidate);
    }
  };

  return {
    acquire(target, options) {
      if (closed) {
        throw new Error("Workspace file connections are closed.");
      }
      const allowReplace = options?.allowReplace ?? true;
      const slotKey = JSON.stringify([target.namespaceId, target.agentId]);
      const now = Date.now();
      let connection = shared.get(slotKey);
      let reused = false;
      let preserveExistingSlot = false;

      if (connection !== undefined) {
        const matches =
          !connection.retired &&
          now < connection.expiresAt &&
          now < connection.idleUntil &&
          connection.revisionId === target.revisionId &&
          connection.url === target.url &&
          connection.apiKey === target.apiKey &&
          (!connection.established || connection.client.connected);
        if (matches) {
          clearTimeout(connection.idleTimer);
          connection.idleTimer = undefined;
          connection.idleUntil = Number.POSITIVE_INFINITY;
          // Refresh LRU order.
          shared.delete(slotKey);
          shared.set(slotKey, connection);
          reused = connection.established;
        } else if (!allowReplace) {
          // A retry must not retire or overwrite a newer pooled slot installed while it was in flight.
          preserveExistingSlot = true;
          connection = undefined;
        } else {
          // A replacement must not interrupt an already dispatched write.
          if (connection.established && !connection.client.connected) {
            discard(connection);
          } else {
            retire(connection);
          }
          connection = undefined;
        }
      }

      if (connection === undefined) {
        if (!preserveExistingSlot) {
          evictIfFull();
        }
        connection = connect(target, slotKey);
        if (preserveExistingSlot) {
          // One-shot connection: never published into shared and stopped as soon as released.
          connection.retired = true;
        } else if (!connection.retired) {
          shared.set(slotKey, connection);
        }
      }

      const acquired = connection;
      acquired.requests += 1;
      let released = false;
      return {
        hello: acquired.hello,
        reused,
        request: (method, params, options) =>
          acquired.client.request(method, params, options).catch((error: unknown) => {
            // Only a Gateway reply or caller cancellation leaves the connection healthy.
            if (!(error instanceof GatewayClientRequestError) && !options.signal?.aborted) {
              retire(acquired);
            }
            throw error;
          }),
        release() {
          if (released) {
            return;
          }
          released = true;
          acquired.requests -= 1;
          if (acquired.requests !== 0) {
            return;
          }
          if (acquired.retired || !acquired.established) {
            retire(acquired);
            return;
          }
          acquired.idleUntil = Date.now() + CONNECTION_IDLE_TIMEOUT_MS;
          acquired.idleTimer = setTimeout(() => retire(acquired), CONNECTION_IDLE_TIMEOUT_MS);
          acquired.idleTimer.unref?.();
        },
      };
    },
    async close() {
      closed = true;
      await Promise.all(
        [...open].map((connection) => {
          withdraw(connection);
          return stop(connection);
        }),
      );
    },
  };
}
