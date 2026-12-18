import type { LookupFunction, Socket } from "node:net";
import type { OAuthRefreshAttempt } from "@openclaw-enterprise/contracts";
import { Agent, buildConnector, type Dispatcher } from "undici";

/** One refresh owns this dispatcher. Never share its sockets across grants. */
export function createOAuthRefreshDispatcher(
  attempt: OAuthRefreshAttempt,
  signal: AbortSignal,
  options: { lookup?: LookupFunction; maxResponseSize?: number } = {},
): Dispatcher {
  const connect = buildConnector({ allowH2: false, lookup: options.lookup, signal });
  const agent = new Agent({
    allowH2: false,
    ...(options.maxResponseSize !== undefined && { maxResponseSize: options.maxResponseSize }),
    connect(settings, callback) {
      connect(settings, (error, socket) => {
        if (error) {
          callback(error, null);
          return;
        }
        void claimBeforeHandoff(socket, callback);
      });
    },
  });

  // The connector has verified TLS. Hold the socket away from Undici until the grant
  // is claimed. A disconnect or timeout during that write must settle the connector once.
  async function claimBeforeHandoff(socket: Socket, callback: buildConnector.Callback) {
    let pending = true;
    const usable = () =>
      !signal.aborted && !agent.destroyed && socket.writable && !socket.readableEnded;
    const fail = () => finish(false);

    function finish(claimed: boolean) {
      if (!pending) {
        return;
      }
      pending = false;
      socket.off("error", fail).off("close", fail).off("end", fail);
      signal.removeEventListener("abort", fail);
      if (!claimed || !usable()) {
        socket.destroy();
        callback(new Error("OAuth refresh connection unavailable."), null);
        return;
      }
      callback(null, socket);
    }
    if (!usable()) {
      fail();
      return;
    }
    socket.once("error", fail).once("close", fail).once("end", fail);
    signal.addEventListener("abort", fail, { once: true });
    try {
      await attempt.claim();
    } catch {
      fail();
      return;
    }
    finish(true);
  }

  // Undici calls this hook before writing any headers, including on a retry (e.g. HTTP 421).
  // The attempt refuses a second send even if the connection is reused.
  return agent.compose((dispatch) => (request, handler) => {
    const start = handler.onRequestStart;
    handler.onRequestStart = (controller, context) => {
      if (signal.aborted || agent.destroyed) {
        controller.abort(new Error("OAuth refresh attempt has ended."));
        return;
      }
      try {
        attempt.sending();
      } catch {
        controller.abort(new Error("OAuth refresh request refused."));
        return;
      }
      start?.call(handler, controller, context);
    };
    return dispatch(request, handler);
  });
}
