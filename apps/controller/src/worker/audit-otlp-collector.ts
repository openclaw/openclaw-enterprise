import { lookup } from "node:dns";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { checkServerIdentity, type TLSSocket } from "node:tls";
import { asRecord, readCappedBody, sha256Hex } from "@openclaw-enterprise/utils";

import { readPublicCaBundle } from "../composition/installation-config.ts";

interface Accepted {
  readonly status: "accepted";
  readonly ids: readonly string[];
  readonly skippedIds?: readonly string[];
  readonly warning?: boolean;
}

interface Rejected {
  readonly status: "rejected";
  readonly count: number;
  readonly reason: "permanent" | "partial" | "unconfirmed";
  readonly ids?: readonly string[];
  readonly skippedIds?: readonly string[];
}

interface Retry {
  readonly status: "retry";
  readonly ambiguous: boolean;
  readonly delayMs?: number;
  readonly ids?: readonly string[];
  readonly skippedIds?: readonly string[];
}

interface Cancelled {
  readonly status: "cancelled";
}

interface Deferred {
  readonly status: "deferred";
  readonly ids?: readonly string[];
  readonly skippedIds?: readonly string[];
}

export type CollectorResult = Accepted | Rejected | Retry | Cancelled | Deferred;

export interface PreparedCollectorPayload {
  readonly status: "ready";
  readonly body: string;
  readonly count: number;
  readonly ids: readonly string[];
  readonly skippedIds?: readonly string[];
}

export interface DeferredCollectorPayload {
  readonly status: "deferred";
}

export interface CancelledCollectorPayload {
  readonly status: "cancelled";
}

export type CollectorPrepareResult =
  PreparedCollectorPayload | DeferredCollectorPayload | CancelledCollectorPayload;

export interface AuditOtlpCollectorOptions {
  readonly connectTimeoutMs?: number;
  readonly sendTimeoutMs?: number;
}

export interface AuditOtlpCollector {
  readonly destinationId: string;
  send(
    prepare: () => Promise<CollectorPrepareResult>,
    signal: AbortSignal,
  ): Promise<CollectorResult>;
}

type SendPhase = "connecting" | "preparing" | "sending" | "done";

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_SEND_TIMEOUT_MS = 10_000;
// prepareAuditOtlp renews a 30-second lease. Leave the normal send window available.
const MAX_PREPARE_MS = 30_000 - DEFAULT_SEND_TIMEOUT_MS;
const MAX_RETRY_DELAY_MS = 300_000;
const MAX_TOKEN_FILE_BYTES = 8_192;
const TOKEN_PATTERN = /^[\w.~+/-]{1,4096}={0,2}$/;
const PERMANENT_TLS_ERROR_PATTERN =
  /^(ERR_TLS_CERT_ALTNAME_INVALID|CERT_|DEPTH_ZERO_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_|SELF_SIGNED_)/;
const RETRYABLE = new Set([429, 502, 503, 504]);
const blockedAddresses = new BlockList();
blockedAddresses.addSubnet("0.0.0.0", 8);
blockedAddresses.addSubnet("127.0.0.0", 8);
blockedAddresses.addSubnet("169.254.0.0", 16);
blockedAddresses.addSubnet("224.0.0.0", 3);
blockedAddresses.addAddress("::", "ipv6");
blockedAddresses.addAddress("::1", "ipv6");
blockedAddresses.addSubnet("fe80::", 10, "ipv6");
blockedAddresses.addSubnet("ff00::", 8, "ipv6");

export function retryDelay(value: string | undefined): number {
  if (value === undefined) {
    return 0;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const normalized = trimmed.replace(/^0+/, "") || "0";
    if (normalized.length > 9) {
      return MAX_RETRY_DELAY_MS;
    }
    const ms = Number(normalized) * 1_000;
    return Number.isFinite(ms) ? Math.min(MAX_RETRY_DELAY_MS, Math.max(0, ms)) : MAX_RETRY_DELAY_MS;
  }
  const ms = Date.parse(trimmed) - Date.now();
  return Number.isFinite(ms) ? Math.min(MAX_RETRY_DELAY_MS, Math.max(0, ms)) : 0;
}

export function isPermanentTlsErrorCode(code: string): boolean {
  return PERMANENT_TLS_ERROR_PATTERN.test(code);
}

function partialSuccessResult(
  value: unknown,
  count: number,
  ids: readonly string[],
  skipped: { readonly skippedIds?: readonly string[] },
): Accepted | Rejected {
  // Never replay a partial response, even when its rejection count is invalid.
  const partial = asRecord(value);
  if (!partial) {
    return { status: "rejected", count: 0, reason: "unconfirmed", ids, ...skipped };
  }
  const { rejectedLogRecords: rejected = 0, errorMessage = "" } = partial;
  const parsed =
    typeof rejected === "string" && /^\d+$/.test(rejected) ? Number(rejected) : rejected;
  if (
    typeof parsed !== "number" ||
    !Number.isInteger(parsed) ||
    parsed < 0 ||
    parsed > count ||
    typeof errorMessage !== "string"
  ) {
    return { status: "rejected", count: 0, reason: "unconfirmed", ids, ...skipped };
  }
  if (parsed > 0) {
    return { status: "rejected", count: parsed, reason: "partial", ids, ...skipped };
  }
  return errorMessage
    ? { status: "accepted", warning: true, ids, ...skipped }
    : { status: "accepted", ids, ...skipped };
}

async function responseResult(
  response: IncomingMessage,
  count: number,
  ids: readonly string[],
  skippedIds?: readonly string[],
): Promise<CollectorResult> {
  const skipped = skippedIds?.length ? { skippedIds } : {};
  try {
    const status = response.statusCode ?? 0;
    if (RETRYABLE.has(status)) {
      return {
        status: "retry",
        ambiguous: status === 502 || status === 504,
        delayMs: retryDelay(response.headers["retry-after"]),
        ids,
        ...skipped,
      };
    }
    if (status !== 200) {
      return { status: "rejected", count, reason: "permanent", ids, ...skipped };
    }
    const mediaType = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      return { status: "rejected", count: 0, reason: "unconfirmed", ids, ...skipped };
    }
    let body: Buffer | undefined;
    try {
      body = await readCappedBody(Readable.toWeb(response), 16_384);
    } catch {
      return { status: "retry", ambiguous: true, ids, ...skipped };
    }
    if (body === undefined) {
      return { status: "rejected", count: 0, reason: "unconfirmed", ids, ...skipped };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      // The Collector returned HTTP 200 and finished its body; never replay a malformed 200 OK.
      return { status: "rejected", count: 0, reason: "unconfirmed", ids, ...skipped };
    }
    const value = asRecord(parsed);
    if (!value) {
      return { status: "rejected", count: 0, reason: "unconfirmed", ids, ...skipped };
    }
    if (value.partialSuccess == null) {
      return { status: "accepted", ids, ...skipped };
    }
    return partialSuccessResult(value.partialSuccess, count, ids, skipped);
  } catch {
    return { status: "retry", ambiguous: true, ids, ...skipped };
  } finally {
    response.destroy();
  }
}

async function readTokenFile(tokenPath: string): Promise<string> {
  // Open non-blocking so a FIFO fails handle.stat() without blocking or TOCTOU.
  const handle = await open(tokenPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_TOKEN_FILE_BYTES) {
      throw new Error("Audit Collector token file exceeds size limit");
    }
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < info.size) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset, offset);
      if (bytesRead === 0) {
        break;
      }
      offset += bytesRead;
    }
    const extra = Buffer.alloc(1);
    const { bytesRead: trailing } = await handle.read(extra, 0, 1, offset);
    if (trailing > 0) {
      throw new Error("Audit Collector token file grew past size limit");
    }
    const token = buffer.subarray(0, offset).toString("utf8").trim();
    if (!TOKEN_PATTERN.test(token)) {
      throw new Error("Audit Collector bearer token is invalid");
    }
    return token;
  } finally {
    await handle.close();
  }
}

export async function loadAuditOtlpCollector(
  environment: Readonly<NodeJS.ProcessEnv>,
  mode: "development" | "production",
  options?: AuditOtlpCollectorOptions,
): Promise<AuditOtlpCollector | undefined> {
  const configured = environment.OCC_AUDIT_OTLP_ENDPOINT;
  const caPath = environment.OCC_AUDIT_OTLP_CA_FILE;
  const tokenPath = environment.OCC_AUDIT_OTLP_TOKEN_FILE;
  const pin = environment.OCC_AUDIT_OTLP_CERT_SHA256;
  const invalid = new Error(
    "OCC_AUDIT_OTLP_ENDPOINT requires a pinned HTTPS logs receiver and a bearer token file.",
  );
  if (configured === undefined) {
    if (pin !== undefined || tokenPath !== undefined || caPath !== undefined) {
      throw invalid;
    }
    return undefined;
  }
  const endpoint = URL.parse(configured);
  if (!endpoint || configured !== `https://${endpoint.host}/v1/logs` || endpoint.port === "0") {
    throw invalid;
  }
  const host = endpoint.hostname;
  const loopback = mode === "development" && host === "localhost";
  if (
    !loopback &&
    (isIP(host) !== 0 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) || host.endsWith(".localhost"))
  ) {
    throw invalid;
  }
  if (
    !pin ||
    !/^[a-f0-9]{64}$/.test(pin) ||
    !tokenPath ||
    !isAbsolute(tokenPath) ||
    (caPath !== undefined && !isAbsolute(caPath))
  ) {
    throw invalid;
  }
  let ca: string | undefined;
  try {
    await readTokenFile(tokenPath);
    if (caPath !== undefined) {
      ca = await readPublicCaBundle(caPath);
    }
  } catch {
    throw invalid;
  }

  const connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const sendTimeoutMs = options?.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;

  async function readCurrentToken(): Promise<string | undefined> {
    try {
      return await readTokenFile(tokenPath!);
    } catch {
      return undefined;
    }
  }

  return {
    destinationId: sha256Hex(`${configured}\n${pin}`),
    async send(prepare, signal) {
      if (signal.aborted) {
        return { status: "deferred" };
      }
      let phase: SendPhase = "connecting";
      let untrustedPeer = false;
      let peerClosed = false;
      let connectedSocket: TLSSocket | undefined;
      let preparedIds: readonly string[] = [];
      let preparedSkippedIds: readonly string[] | undefined;
      let settleConnect: ((error: Error | undefined) => void) | undefined;
      let settleSend: ((outcome: CollectorResult | Promise<CollectorResult>) => void) | undefined;

      const requestAbort = new AbortController();
      const forwardAbort = () => {
        requestAbort.abort(signal.reason);
      };
      signal.addEventListener("abort", forwardAbort, { once: true });
      let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        requestAbort.abort(new Error("Audit Collector connect timeout"));
      }, connectTimeoutMs);
      let sendTimer: ReturnType<typeof setTimeout> | undefined;

      const outgoing = request(endpoint, {
        agent: false,
        lookup(hostname, lookupOptions, callback) {
          lookup(hostname, { ...lookupOptions, all: true }, (error, addresses) => {
            const allowed = (addresses ?? []).filter(({ address, family }) =>
              loopback
                ? address === "127.0.0.1" || address === "::1"
                : !blockedAddresses.check(address, family === 6 ? "ipv6" : "ipv4"),
            );
            const address = allowed[0];
            if (error || !address) {
              untrustedPeer = !error;
              callback(
                error ?? new Error("Unapproved audit Collector address"),
                lookupOptions.all ? [] : "",
                0,
              );
              return;
            }
            if (lookupOptions.all) {
              callback(null, allowed);
            } else {
              callback(null, address.address, address.family);
            }
          });
        },
        method: "POST",
        signal: requestAbort.signal,
        ca,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        checkServerIdentity(hostname, certificate) {
          const error = checkServerIdentity(hostname, certificate);
          if (error || certificate.fingerprint256.replaceAll(":", "").toLowerCase() !== pin) {
            untrustedPeer = true;
            return new Error("Unapproved audit Collector certificate");
          }
          return undefined;
        },
      });

      const handlePhaseFailure = (error: Error) => {
        if (phase === "connecting") {
          settleConnect?.(error);
          return;
        }
        if (phase === "preparing") {
          peerClosed = true;
          return;
        }
        if (phase === "sending") {
          settleSend?.({
            status: "retry",
            ambiguous: true,
            ids: preparedIds,
            ...(preparedSkippedIds?.length ? { skippedIds: preparedSkippedIds } : {}),
          });
        }
      };
      const handlePhaseClose = () => {
        handlePhaseFailure(new Error("Audit Collector connection closed"));
      };
      const handleSocketEnd = () => {
        if (phase === "preparing") {
          peerClosed = true;
        }
      };

      // Attach persistent listeners once across all phases so no microtask gap or secondary
      // socket error during teardown can ever surface as an unhandled 'error' event.
      outgoing.on("error", handlePhaseFailure);
      outgoing.on("close", handlePhaseClose);

      const socketUnavailable = () =>
        signal.aborted ||
        peerClosed ||
        outgoing.destroyed ||
        connectedSocket === undefined ||
        connectedSocket.destroyed ||
        !connectedSocket.writable ||
        connectedSocket.readableEnded;

      try {
        const failure = await new Promise<Error | undefined>((resolve) => {
          let connectSettled = false;
          settleConnect = (error) => {
            if (connectSettled) {
              return;
            }
            connectSettled = true;
            settleConnect = undefined;
            phase = error === undefined ? "preparing" : "done";
            resolve(error);
          };
          outgoing.once("socket", (socket: TLSSocket) => {
            connectedSocket = socket;
            socket.on("error", handlePhaseFailure);
            socket.on("end", handleSocketEnd);
            socket.on("close", handlePhaseClose);
            if (socket.authorized) {
              settleConnect?.(undefined);
              return;
            }
            socket.once("secureConnect", () => {
              settleConnect?.(undefined);
            });
          });
        });
        clearTimeout(connectTimer);
        connectTimer = undefined;
        // Let the final authority transaction finish cleanly without aborting mid-prepare.
        signal.removeEventListener("abort", forwardAbort);

        if (failure) {
          if (signal.aborted && !untrustedPeer) {
            return { status: "deferred" };
          }
          const code = "code" in failure ? String(failure.code) : "";
          if (untrustedPeer || isPermanentTlsErrorCode(code)) {
            return { status: "rejected", count: 0, reason: "permanent" };
          }
          return { status: "retry", ambiguous: false };
        }

        if (socketUnavailable()) {
          return { status: "deferred" };
        }

        // Validate and load the current bearer token BEFORE prepare() marks sending = true.
        const currentToken = await readCurrentToken();
        if (socketUnavailable()) {
          return { status: "deferred" };
        }
        if (currentToken === undefined) {
          return { status: "retry", ambiguous: false };
        }

        // Start before the renewal so a delayed commit or callback cannot extend the lease.
        const writeDeadline = performance.now() + MAX_PREPARE_MS;
        const wallDeadline = Date.now() + MAX_PREPARE_MS;
        const prepared = await prepare();
        if (prepared.status === "cancelled") {
          return { status: "cancelled" };
        }
        if (prepared.status === "deferred") {
          return { status: "deferred" };
        }

        preparedIds = prepared.ids;
        preparedSkippedIds = prepared.skippedIds;
        const skipped = preparedSkippedIds?.length ? { skippedIds: preparedSkippedIds } : {};

        // Nothing has been written to the socket yet: defer so the lease releases without
        // burning retry attempts or bumping failure counters.
        if (socketUnavailable()) {
          return { status: "deferred", ids: prepared.ids, ...skipped };
        }

        phase = "sending";
        sendTimer = setTimeout(() => {
          requestAbort.abort(new Error("Audit Collector send timeout"));
        }, sendTimeoutMs);
        signal.addEventListener("abort", forwardAbort, { once: true });

        outgoing.setHeader("authorization", `Bearer ${currentToken}`);
        outgoing.setHeader("content-type", "application/json");
        outgoing.setHeader("content-length", Buffer.byteLength(prepared.body));
        return await new Promise<CollectorResult>((resolve) => {
          let sendSettled = false;
          settleSend = (outcome) => {
            if (sendSettled) {
              return;
            }
            sendSettled = true;
            settleSend = undefined;
            phase = "done";
            resolve(outcome);
          };
          outgoing.once("upgrade", (_response, socket) => {
            settleSend?.({
              status: "rejected",
              count: 0,
              reason: "unconfirmed",
              ids: prepared.ids,
              ...skipped,
            });
            socket.destroy();
          });
          outgoing.once("response", (response) =>
            settleSend?.(
              responseResult(response, prepared.count, prepared.ids, preparedSkippedIds),
            ),
          );
          // Wall time also covers host suspend on systems where the monotonic clock pauses.
          if (Date.now() >= wallDeadline || performance.now() >= writeDeadline) {
            settleSend({ status: "deferred", ids: prepared.ids, ...skipped });
            return;
          }
          outgoing.end(prepared.body);
        });
      } finally {
        phase = "done";
        clearTimeout(connectTimer);
        clearTimeout(sendTimer);
        signal.removeEventListener("abort", forwardAbort);
        outgoing.destroy();
      }
    },
  };
}
