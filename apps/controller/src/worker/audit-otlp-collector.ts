import { createHash } from "node:crypto";
import { lookup } from "node:dns";
import { readFile } from "node:fs/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { isAbsolute } from "node:path";
import { checkServerIdentity, type TLSSocket } from "node:tls";

import { readPublicCaBundle } from "../composition/installation-config.ts";

interface Accepted {
  readonly status: "accepted";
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

const RESPONSE_LIMIT = 16_384;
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
    return undefined;
  }
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(300_000, Math.max(0, ms)) : undefined;
}

function responseResult(body: string, count: number): CollectorResult {
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { status: "retry", ambiguous: true };
    }
    if (!("partialSuccess" in value)) {
      // OTLP JSON consumers ignore unknown fields.
      return { status: "accepted" };
    }
    // OTLP forbids retry on any partial success response. An invalid rejection
    // count is accounted as unconfirmed by the caller, without replay.
    const partial = value.partialSuccess;
    if (partial === null || typeof partial !== "object" || Array.isArray(partial)) {
      return { status: "rejected", count: 0, reason: "unconfirmed" };
    }
    const rejected = "rejectedLogRecords" in partial ? partial.rejectedLogRecords : 0;
    const parsed =
      typeof rejected === "string" && /^\d+$/.test(rejected) ? Number(rejected) : rejected;
    if (
      typeof parsed !== "number" ||
      !Number.isSafeInteger(parsed) ||
      parsed < 0 ||
      parsed > count
    ) {
      return { status: "rejected", count: 0, reason: "unconfirmed" };
    }
    if (parsed === 0 && (!("errorMessage" in partial) || partial.errorMessage === "")) {
      return { status: "accepted" };
    }
    return { status: "rejected", count: parsed, reason: "partial" };
  } catch {
    return { status: "retry", ambiguous: true };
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
  const invalid = () =>
    new Error(
      "OCC_AUDIT_OTLP_ENDPOINT requires a pinned HTTPS logs receiver and a bearer token file.",
    );
  if (!URL.canParse(configured)) {
    throw invalid();
  }
  const endpoint = new URL(configured);
  const host = endpoint.hostname;
  const loopback = mode === "development" && host === "localhost";
  if (
    endpoint.protocol !== "https:" ||
    endpoint.href !== configured ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.pathname !== "/v1/logs" ||
    (!loopback &&
      (isIP(host) !== 0 ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host) ||
        host.endsWith(".localhost")))
  ) {
    throw invalid();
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
    throw invalid();
  }
  let ca: string | undefined;
  let token: string;
  try {
    token = (await readFile(tokenPath, "utf8")).trim();
    if (caPath !== undefined) {
      ca = await readPublicCaBundle(caPath);
    }
  } catch {
    throw invalid();
  }
  if (!/^[\w.~+/-]{1,4096}={0,2}$/.test(token)) {
    throw invalid();
  }
  const destinationId = createHash("sha256")
    .update(endpoint.href)
    .update("\n")
    .update(pin)
    .digest("hex");

  return {
    destinationId,
    send(prepare, signal) {
      return new Promise((resolve, reject) => {
        let count = 0;
        let untrustedPeer = false;
        const outgoing = request(
          endpoint,
          {
            agent: false,
            lookup(hostname, options, callback) {
              lookup(hostname, { ...options, all: true }, (error, addresses) => {
                const allowed = (addresses ?? []).filter(({ address, family }) =>
                  loopback
                    ? address === "127.0.0.1"
                    : !blockedAddresses.check(address, family === 6 ? "ipv6" : "ipv4"),
                );
                const address = allowed?.[0];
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
          },
          (response) => {
            const status = response.statusCode ?? 0;
            if (status !== 200) {
              if (RETRYABLE.has(status)) {
                const delayMs = retryDelay(response.headers["retry-after"]);
                resolve({
                  status: "retry",
                  ambiguous: status === 502 || status === 504,
                  ...(delayMs === undefined ? {} : { delayMs }),
                });
              } else {
                resolve({ status: "rejected", count, reason: "permanent" });
              }
              response.destroy();
              return;
            }
            const mediaType = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
            if (mediaType !== "application/json") {
              resolve({ status: "rejected", count: 0, reason: "unconfirmed" });
              response.destroy();
              return;
            }
            const chunks: Buffer[] = [];
            let size = 0;
            response.on("error", () => resolve({ status: "retry", ambiguous: true }));
            response.on("data", (chunk: Buffer) => {
              size += chunk.length;
              if (size > RESPONSE_LIMIT) {
                resolve({ status: "rejected", count: 0, reason: "unconfirmed" });
                response.destroy();
              } else {
                chunks.push(chunk);
              }
            });
            response.once("end", () =>
              resolve(responseResult(Buffer.concat(chunks).toString("utf8"), count)),
            );
          },
        );
        outgoing.once("error", (error) => {
          if (
            untrustedPeer ||
            /^(ERR_TLS_|CERT_|DEPTH_ZERO_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_|SELF_SIGNED_)/.test(
              String("code" in error ? error.code : ""),
            )
          ) {
            resolve({ status: "rejected", count, reason: "permanent" });
          } else {
            resolve({ status: "retry", ambiguous: count > 0 });
          }
        });
        outgoing.once("socket", (socket: TLSSocket) => {
          socket.once("secureConnect", () => {
            void prepare()
              .then((payload) => {
                if (payload === undefined || signal.aborted) {
                  resolve({ status: "cancelled" });
                  outgoing.destroy();
                  return;
                }
                outgoing.setHeader("authorization", `Bearer ${token}`);
                outgoing.setHeader("content-type", "application/json");
                outgoing.setHeader("content-length", Buffer.byteLength(payload.body));
                count = payload.count;
                outgoing.end(payload.body);
              })
              .catch((error: unknown) => {
                reject(error);
                outgoing.destroy();
              });
          });
        });
      });
    },
  };
}
