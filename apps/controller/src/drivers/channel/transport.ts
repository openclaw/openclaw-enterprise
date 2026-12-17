import { isIP } from "node:net";

import type { NetworkDestinationRule } from "@openclaw-enterprise/contracts";
import { ChannelDirectoryError, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { asRecord, hasControlCharacter, readCappedBody } from "@openclaw-enterprise/utils";
import { fetch as undiciFetch, ProxyAgent } from "undici";

const PROXY_ENDPOINT =
  /^https?:\/\/((?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}):([1-9][0-9]{0,4})$/;
const MANAGED_SERVICE_PROXY_ENDPOINT =
  /^https?:\/\/([a-z]([-a-z0-9]*[a-z0-9])?\.[a-z0-9]([-a-z0-9]*[a-z0-9])?\.svc):([1-9][0-9]{0,4})$/;
// Each provider request has this budget; the caller's signal can end it sooner.
export const REQUEST_TIMEOUT_MS = 8_000;
// Slack user and channel pages are the largest bodies that a bundled Driver reads.
const MAX_BODY_BYTES = 8_000_000;

export type ChannelRequest = (
  url: URL,
  options: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: URLSearchParams;
    readonly signal: AbortSignal;
    readonly redirect: "error";
  },
) => Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly body: {
    cancel(): Promise<void>;
    getReader(): {
      read(): Promise<ReadableStreamReadResult<Uint8Array>>;
      cancel(): Promise<void>;
      releaseLock(): void;
    };
  } | null;
}>;

/** The OCC provider listener shared by every bundled Channel Driver. */
export interface ChannelProviderTransport {
  readonly proxyUrl?: string;
  readonly managedProxyHosts?: readonly string[];
  /** Production refuses provider requests when the managed OCC listener is absent. */
  readonly expectProxy?: boolean;
  /** HTTP seam at the provider boundary for protocol fixtures; unused with a proxy. */
  readonly request?: ChannelRequest;
}

/**
 * The provider request function of every bundled Channel Driver: the operator-selected OCC
 * egress listener, or none when production expects that listener and it is absent.
 */
export function channelRequest(transport: ChannelProviderTransport): ChannelRequest | undefined {
  if (transport.proxyUrl !== undefined) {
    const proxy = channelProxyAgent(transport.proxyUrl, transport.managedProxyHosts ?? []);
    // Node's built-in fetch does not use an external Undici dispatcher.
    return (url, init) => undiciFetch(url, { ...init, dispatcher: proxy });
  }
  if (transport.expectProxy === true) {
    return undefined;
  }
  return transport.request ?? globalThis.fetch;
}

/** Admit only a literal IPv4 proxy or the exact managed OCC egress Service, with a port. */
function channelProxyAgent(proxyUrl: string, managedProxyHosts: readonly string[]): ProxyAgent {
  const endpoint = PROXY_ENDPOINT.exec(proxyUrl);
  const managedEndpoint = MANAGED_SERVICE_PROXY_ENDPOINT.exec(proxyUrl);
  const address = endpoint?.[1];
  const managedHost = managedEndpoint?.[1];
  const managedService = managedHost !== undefined && managedProxyHosts.includes(managedHost);
  const port = endpoint?.[2] ?? managedEndpoint?.[4];
  if (
    port === undefined ||
    Number(port) > 65535 ||
    (!managedService && (address === undefined || isIP(address) !== 4))
  ) {
    throw new Error(
      "Channel directory proxy must be an HTTP(S) literal IPv4 endpoint or the exact managed Kubernetes Service endpoint with an explicit port.",
    );
  }
  // The unspecified address cannot identify a managed listener.
  if (address === "0.0.0.0") {
    throw new Error(
      "Channel directory proxy must not use host 0.0.0.0, which names no proxy address.",
    );
  }
  return new ProxyAgent(proxyUrl);
}

/** Without a request function, a Driver refuses provider work; it never connects directly. */
export function requireRoute(request: ChannelRequest | undefined): ChannelRequest {
  if (request === undefined) {
    throw new ResourceStateConflictError(
      "Managed channel egress is not configured for OCC provider requests. Ask an Installation administrator to enable the channel egress fleet.",
    );
  }
  return request;
}

/**
 * Send one provider request and return its JSON object body. A request without an HTTP answer
 * within eight seconds is `unavailable`, 429 is `rate_limited`, and `statusError` classifies
 * other non-2xx answers. Redirects are refused so that a credential never reaches a redirect
 * target.
 */
export async function fetchProviderJson(
  request: ChannelRequest,
  url: URL,
  init: Pick<Parameters<ChannelRequest>[1], "method" | "headers" | "body">,
  signal: AbortSignal | undefined,
  statusError: (status: number) => ChannelDirectoryError = () =>
    new ChannelDirectoryError("unavailable"),
): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Awaited<ReturnType<ChannelRequest>>;
  try {
    response = await request(url, {
      ...init,
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      redirect: "error",
    });
  } catch {
    throw new ChannelDirectoryError("unavailable");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw response.status === 429
      ? new ChannelDirectoryError("rate_limited")
      : statusError(response.status);
  }
  let body: Record<string, unknown> | undefined;
  try {
    // Bound consumption, not just parsing: a bad provider must not exhaust API memory.
    const bytes = await readCappedBody(response.body, MAX_BODY_BYTES);
    body = bytes === undefined ? undefined : asRecord(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw new ChannelDirectoryError("invalid_response");
  }
  if (body === undefined) {
    throw new ChannelDirectoryError("invalid_response");
  }
  return body;
}

/** A provider string that OCC accepts in a lookup result, or undefined. */
export function boundedText(value: unknown, maxLength = 200): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    !hasControlCharacter(value)
    ? value
    : undefined;
}

/** HTTPS rules for each provider host, one per match mode. */
export function httpsDestinations(
  names: readonly string[],
  matches: readonly ("exact" | "subdomains")[],
): NetworkDestinationRule[] {
  return names.flatMap((name) =>
    matches.map((match) => ({ destination: { kind: "dns" as const, name, match }, ports: [443] })),
  );
}
