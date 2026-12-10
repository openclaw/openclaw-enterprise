import { lookup } from "node:dns";
import { readFile } from "node:fs/promises";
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
  readonly warning?: boolean;
}
interface Rejected {
  readonly status: "rejected";
  readonly count: number;
  readonly reason: "permanent" | "partial" | "unconfirmed";
}
interface Retry {
  readonly status: "retry";
  readonly ambiguous: boolean;
  readonly delayMs?: number;
}
interface Cancelled {
  readonly status: "cancelled";
}

type CollectorResult = Accepted | Rejected | Retry | Cancelled;

export interface AuditOtlpCollector {
  readonly destinationId: string;
  send(
    prepare: () => Promise<{ body: string; count: number } | undefined>,
    signal: AbortSignal,
  ): Promise<CollectorResult>;
}

const UNCONFIRMED: Rejected = { status: "rejected", count: 0, reason: "unconfirmed" };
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

function retryDelay(value: string | undefined) {
  if (value === undefined) {
    return 0;
  }
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(300_000, Math.max(0, ms)) : 0;
}

function partialSuccessResult(value: unknown, count: number): Accepted | Rejected {
  // Never replay a partial response, even when its rejection count is invalid.
  const partial = asRecord(value);
  if (!partial) {
    return UNCONFIRMED;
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
    return UNCONFIRMED;
  }
  if (parsed > 0) {
    return { status: "rejected", count: parsed, reason: "partial" };
  }
  return errorMessage ? { status: "accepted", warning: true } : { status: "accepted" };
}

async function responseResult(response: IncomingMessage, count: number): Promise<CollectorResult> {
  try {
    const status = response.statusCode ?? 0;
    if (RETRYABLE.has(status)) {
      return {
        status: "retry",
        ambiguous: status === 502 || status === 504,
        delayMs: retryDelay(response.headers["retry-after"]),
      };
    }
    if (status !== 200) {
      return { status: "rejected", count, reason: "permanent" };
    }
    const mediaType = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (mediaType !== "application/json") {
      return UNCONFIRMED;
    }
    const body = await readCappedBody(Readable.toWeb(response), 16_384);
    if (!body) {
      return UNCONFIRMED;
    }
    const value = asRecord(JSON.parse(body.toString("utf8")));
    if (!value) {
      return { status: "retry", ambiguous: true };
    }
    return "partialSuccess" in value
      ? partialSuccessResult(value.partialSuccess, count)
      : { status: "accepted" };
  } catch {
    return { status: "retry", ambiguous: true };
  } finally {
    response.destroy();
  }
}

export async function loadAuditOtlpCollector(
  environment: Readonly<NodeJS.ProcessEnv>,
  mode: "development" | "production",
): Promise<AuditOtlpCollector | undefined> {
  const configured = environment.OCC_AUDIT_OTLP_ENDPOINT;
  if (configured === undefined) {
    return undefined;
  }
  const invalid = new Error(
    "OCC_AUDIT_OTLP_ENDPOINT requires a pinned HTTPS logs receiver and a bearer token file.",
  );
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
  const caPath = environment.OCC_AUDIT_OTLP_CA_FILE;
  const tokenPath = environment.OCC_AUDIT_OTLP_TOKEN_FILE;
  const pin = environment.OCC_AUDIT_OTLP_CERT_SHA256;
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
  let token: string;
  try {
    token = (await readFile(tokenPath, "utf8")).trim();
    if (caPath !== undefined) {
      ca = await readPublicCaBundle(caPath);
    }
  } catch {
    throw invalid;
  }
  if (!/^[\w.~+/-]{1,4096}={0,2}$/.test(token)) {
    throw invalid;
  }

  return {
    destinationId: sha256Hex(`${configured}\n${pin}`),
    async send(prepare, signal) {
      let untrustedPeer = false;
      const outgoing = request(endpoint, {
        agent: false,
        lookup(hostname, options, callback) {
          lookup(hostname, { ...options, all: true }, (error, addresses) => {
            const allowed = (addresses ?? []).filter(({ address, family }) =>
              loopback
                ? address === "127.0.0.1"
                : !blockedAddresses.check(address, family === 6 ? "ipv6" : "ipv4"),
            );
            const address = allowed[0];
            if (error || !address) {
              untrustedPeer = !error;
              callback(
                error ?? new Error("Unapproved audit Collector address"),
                options.all ? [] : "",
                0,
              );
              return;
            }
            if (options.all) {
              callback(null, allowed);
            } else {
              callback(null, address.address, address.family);
            }
          });
        },
        method: "POST",
        signal,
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
      try {
        const failure = await new Promise<Error | undefined>((resolve) => {
          outgoing.once("error", resolve);
          outgoing.once("socket", (socket: TLSSocket) =>
            socket.once("secureConnect", () => resolve(undefined)),
          );
        });
        if (failure) {
          const code = "code" in failure ? String(failure.code) : "";
          if (
            untrustedPeer ||
            /^(ERR_TLS_|CERT_|DEPTH_ZERO_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_|SELF_SIGNED_)/.test(code)
          ) {
            return { status: "rejected", count: 0, reason: "permanent" };
          }
          return { status: "retry", ambiguous: false };
        }

        // Let the final authority transaction settle even if the peer disconnects.
        const payload = await prepare();
        if (!payload) {
          return { status: "cancelled" };
        }
        if (signal.aborted || outgoing.destroyed) {
          return { status: "retry", ambiguous: false };
        }
        outgoing.setHeader("authorization", `Bearer ${token}`);
        outgoing.setHeader("content-type", "application/json");
        outgoing.setHeader("content-length", Buffer.byteLength(payload.body));
        return await new Promise<CollectorResult>((resolve) => {
          outgoing.once("error", () => resolve({ status: "retry", ambiguous: true }));
          outgoing.once("response", (response) => resolve(responseResult(response, payload.count)));
          outgoing.end(payload.body);
        });
      } finally {
        outgoing.destroy();
      }
    },
  };
}
