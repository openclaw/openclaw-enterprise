import { readFileSync } from "node:fs";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { aborted } from "node:util";
import {
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  extractWWWAuthenticateParams,
  resourceUrlFromServerUrl,
  type FetchLike,
} from "@modelcontextprotocol/client";
import {
  ConnectionTemplateValidationError,
  type McpAuthorizationMetadata,
  type OAuthRefreshAttempt,
  validateConnectionTemplateAuthorization,
  validateOAuthUrl,
} from "@openclaw-enterprise/contracts";
import { DependencyUnavailableError } from "@openclaw-enterprise/occ";
import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, fetch as undiciFetch } from "undici";
import { createOAuthRefreshDispatcher } from "./oauth-refresh-transport.ts";

export type ResolveHost = (host: string) => Promise<LookupAddress[]>;

type McpRequest = (
  url: string | URL,
  options?: RequestInit,
  headersOnly?: boolean,
) => Promise<Response>;
export interface OAuthTransport {
  fetch: McpRequest;
  pinEndpoint: (value: string | URL) => Promise<URL>;
}
export interface OAuthTransportOptions {
  fetchMetadata?: FetchLike;
  resolveHost?: ResolveHost;
}

export type OAuthTransportMode = "manual" | "mcp";

function oauthHttpsEndpoint(value: string | URL, mode: OAuthTransportMode): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href.includes("#") ||
    url.port === "0" ||
    url.hostname.includes("*") ||
    (mode === "mcp" &&
      (!url.hostname.includes(".") || isIP(url.hostname) || url.hostname.startsWith("[")))
  ) {
    throw new ConnectionTemplateValidationError(
      mode === "mcp" ? "serverUrl" : "issuer",
      mode === "mcp"
        ? "Use a public HTTPS MCP endpoint without credentials or a fragment."
        : "Use an HTTPS OAuth endpoint without credentials or a fragment.",
    );
  }
  return url;
}

function mcpHttpsEndpoint(value: string | URL): URL {
  return oauthHttpsEndpoint(value, "mcp");
}

/** The MCP transport URL determines where a worker may present a credential. */
function mcpCredentialEndpoint(serverUrl: string | URL) {
  const server = mcpHttpsEndpoint(serverUrl);
  // OpenShell represents the path as a glob without a query. It must match literally.
  if (server.href.includes("?") || !/^\/[A-Za-z0-9/._~-]{0,255}$/u.test(server.pathname)) {
    throw new ConnectionTemplateValidationError(
      "serverUrl",
      "Use an exact MCP server path without wildcards or a query.",
    );
  }
  return { host: server.hostname, port: Number(server.port || 443), path: server.pathname };
}

const oauthUnavailable = (mode: OAuthTransportMode) =>
  new DependencyUnavailableError(
    mode === "mcp"
      ? "OCC could not reach the MCP OAuth endpoint."
      : "OCC could not reach the OAuth endpoint.",
  );

export async function withOAuthTransport<T>(
  mode: OAuthTransportMode,
  purpose: "metadata" | "token",
  operation: (transport: OAuthTransport) => Promise<T>,
  invalidResponseCode: string,
  signal?: AbortSignal,
  {
    fetchMetadata,
    resolveHost = (host) => lookup(host, { all: true }),
  }: OAuthTransportOptions = {},
  attempt?: OAuthRefreshAttempt,
): Promise<T> {
  const timeout = AbortSignal.timeout(purpose === "metadata" ? 10_000 : 15_000);
  const maxResponseSize = (purpose === "metadata" ? 256 : 64) * 1024;
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  if (deadline.aborted) {
    throw oauthUnavailable(mode);
  }

  const approved = new Map<string, LookupAddress[]>();
  async function pinEndpoint(value: string | URL) {
    const url = oauthHttpsEndpoint(value, mode);
    // A literal manual address is already pinned by the immutable URL; it has no DNS lookup.
    if (mode === "manual" && (isIP(url.hostname) || url.hostname.startsWith("["))) {
      return url;
    }
    if (!approved.has(url.hostname)) {
      const addresses = await resolveHost(url.hostname).catch(() => {
        throw oauthUnavailable(mode);
      });
      deadline.throwIfAborted();
      if (
        !addresses.length ||
        (mode === "mcp" &&
          addresses.some(({ address }) => {
            const ip = ipaddr.parse(address);
            return (
              ip.range() !== "unicast" ||
              (ip.kind() === "ipv6" && !ip.match(ipaddr.parse("2000::"), 3))
            );
          }))
      ) {
        throw new ConnectionTemplateValidationError(
          "serverUrl",
          "The MCP endpoint must resolve only to public addresses.",
        );
      }
      approved.set(url.hostname, addresses);
    }
    return url;
  }

  // TLS still verifies the requested hostname. Connect only to the IPs checked for this
  // operation, even if the authoritative DNS server changes its answer between requests.
  const pinnedLookup: LookupFunction = (host, options, callback) => {
    const addresses = approved.get(host);
    const first = addresses?.[0];
    if (!addresses || !first) {
      return callback(new Error("Unapproved MCP OAuth host."), "");
    }
    if (options.all) {
      return callback(null, addresses);
    }
    callback(null, first.address, first.family);
  };
  const dispatcher =
    attempt && !fetchMetadata
      ? createOAuthRefreshDispatcher(attempt, deadline, { lookup: pinnedLookup, maxResponseSize })
      : new Agent({ allowH2: false, maxResponseSize, connect: { lookup: pinnedLookup } });
  const fetch: McpRequest = async (value, options, headersOnly = false) => {
    const url = await pinEndpoint(value);
    const headers = new Headers(options?.headers);
    headers.set("Accept-Encoding", "identity");
    const request = {
      method: options?.method ?? "GET",
      ...(typeof options?.body === "string" || options?.body instanceof URLSearchParams
        ? { body: options.body.toString() }
        : {}),
      headers,
      dispatcher,
      signal: deadline,
      redirect: "manual" as const,
      credentials: "omit" as const,
    };
    // An injected transport owns its connection, so assume it can send as soon as called.
    if (attempt && fetchMetadata) {
      deadline.throwIfAborted();
      await attempt.claim();
      deadline.throwIfAborted();
      attempt.sending();
    }
    const response = await (
      fetchMetadata
        ? fetchMetadata(url, request)
        : undiciFetch(url, { ...request, headers: Object.fromEntries(headers) })
    ).catch(() => {
      throw oauthUnavailable(mode);
    });
    const encoding = response.headers.get("content-encoding");
    if (
      (encoding && encoding !== "identity") ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel();
      throw new ConnectionTemplateValidationError(
        mode === "mcp" ? "serverUrl" : "issuer",
        mode === "mcp"
          ? "The MCP server returned an unsupported metadata response."
          : "The issuer returned an unsupported OAuth response.",
      );
    }
    if (headersOnly || (!response.ok && purpose === "metadata")) {
      await response.body?.cancel();
    }
    if (response.status >= 500 && purpose === "metadata") {
      throw oauthUnavailable(mode);
    }
    const body =
      headersOnly || (!response.ok && purpose === "metadata") || !response.body
        ? null
        : await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      headers: Object.fromEntries(response.headers),
    });
  };

  try {
    // System DNS lookup itself has no AbortSignal. Bound the entire operation including DNS.
    return await Promise.race([
      operation({ fetch, pinEndpoint }),
      aborted(deadline, approved).then((): never => {
        throw deadline.reason;
      }),
    ]);
  } catch (error) {
    if (deadline.aborted) {
      throw oauthUnavailable(mode);
    }
    if (
      error instanceof ConnectionTemplateValidationError ||
      error instanceof DependencyUnavailableError
    ) {
      throw error;
    }
    // SDK, JSON and URL parser errors can include untrusted document values.
    throw new ConnectionTemplateValidationError(
      mode === "mcp" ? "serverUrl" : "issuer",
      invalidResponseCode,
    );
  } finally {
    await dispatcher.destroy();
  }
}

// A bare origin and its root URL locate the same discovery document. The SDK
// accepts either issuer spelling when given the root URL. Keep tenant paths exact.
function issuerDiscoveryUrl(issuer: string): string {
  return /^https:\/\/[^/\\?#]+$/u.test(issuer) ? issuer + "/" : issuer;
}

/** Use the same issuer metadata checks when saving a Template and exchanging a code. */
export async function discoverMcpIssuer(issuer: string, { fetch, pinEndpoint }: OAuthTransport) {
  validateOAuthUrl("issuer", issuer);
  await pinEndpoint(issuer);
  const discoveryUrl = issuerDiscoveryUrl(issuer);
  const metadata = await discoverAuthorizationServerMetadata(discoveryUrl, {
    async fetchFn(url, init) {
      const response = await fetch(url, init);
      if (
        response.ok &&
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/json"
      ) {
        throw new ConnectionTemplateValidationError(
          "issuer",
          "The issuer must return JSON metadata.",
        );
      }
      return response;
    },
  });
  if (
    !metadata?.authorization_endpoint ||
    !metadata.token_endpoint ||
    issuerDiscoveryUrl(metadata.issuer) !== discoveryUrl ||
    !metadata.response_types_supported.includes("code") ||
    (metadata.grant_types_supported &&
      !metadata.grant_types_supported.includes("authorization_code")) ||
    (metadata.code_challenge_methods_supported &&
      !metadata.code_challenge_methods_supported.includes("S256"))
  ) {
    throw new ConnectionTemplateValidationError(
      "issuer",
      "The selected issuer returned invalid OAuth metadata.",
    );
  }
  const { authorization_endpoint: authorizationUrl, token_endpoint: tokenUrl } = metadata;
  const registrationUrl = metadata.registration_endpoint;
  const revocationUrl =
    "revocation_endpoint" in metadata ? metadata.revocation_endpoint : undefined;
  const endpoints = {
    issuer: metadata.issuer,
    authorizationUrl,
    tokenUrl,
    ...(revocationUrl !== undefined && { revocationUrl }),
  };
  validateConnectionTemplateAuthorization({ ...endpoints, authorizationParameters: {} });
  await pinEndpoint(authorizationUrl);
  await pinEndpoint(tokenUrl);
  if (registrationUrl) {
    await pinEndpoint(registrationUrl);
  }
  if (revocationUrl) {
    await pinEndpoint(revocationUrl);
  }
  return {
    ...endpoints,
    ...(registrationUrl ? { registrationUrl } : {}),
    ...(metadata.authorization_response_iss_parameter_supported === true && {
      authorizationResponseIssParameterSupported: true,
    }),
    ...(metadata.scopes_supported && { supportedScopes: metadata.scopes_supported }),
    ...(metadata.token_endpoint_auth_methods_supported && {
      tokenEndpointAuthMethods: metadata.token_endpoint_auth_methods_supported,
    }),
  };
}

// Only this reviewed, bundled list can authorize shared recipients. An imported
// template or a server advertising the same issuer cannot add another endpoint.
const sharedGrants = [bundledGrant("oce-google-workspace", "google-workspace")];

function bundledGrant(plugin: string, id: string) {
  const path = new URL(
    `../../plugins/${plugin}/ai.openclaw.oce/connection-templates/${id}.json`,
    import.meta.url,
  );
  const { issuer, mcpServers } = JSON.parse(readFileSync(path, "utf8")) as {
    issuer: string;
    mcpServers: { serverUrl: string }[];
  };
  return { id, issuer, servers: new Set(mcpServers.map(({ serverUrl }) => serverUrl)) };
}

export async function discoverMcpAuthorization(
  serverUrl: string,
  selectedIssuer?: string,
  signal?: AbortSignal,
  options?: OAuthTransportOptions,
): Promise<McpAuthorizationMetadata> {
  async function discover(transport: OAuthTransport) {
    const readMetadata = transport.fetch;
    const server = new URL(serverUrl);
    mcpCredentialEndpoint(server);
    const initial = await readMetadata(
      server,
      { headers: { Accept: "application/json, text/event-stream" } },
      true,
    );
    const { resourceMetadataUrl, scope } =
      initial.status === 401 ? extractWWWAuthenticateParams(initial) : {};
    const resource = await discoverOAuthProtectedResourceMetadata(
      server,
      resourceMetadataUrl ? { resourceMetadataUrl } : {},
      readMetadata,
    );
    if (
      !checkResourceAllowed({
        requestedResource: resourceUrlFromServerUrl(server),
        configuredResource: mcpHttpsEndpoint(resource.resource),
      })
    ) {
      throw new ConnectionTemplateValidationError(
        "serverUrl",
        "The advertised resource does not protect this MCP URL.",
      );
    }
    const issuers = [...new Set(resource.authorization_servers ?? [])];
    if (!issuers.length || issuers.length > 32) {
      throw new ConnectionTemplateValidationError(
        "issuer",
        "The resource must advertise valid HTTPS authorization servers.",
      );
    }
    const choices = new Map<string, string>();
    for (const issuer of issuers) {
      validateOAuthUrl("issuer", issuer);
      choices.set(issuerDiscoveryUrl(issuer), issuer);
    }
    const observed = {
      serverUrl: server.href,
      resource: resource.resource,
      requestedScopes: [...new Set(scope?.split(/\s+/u).filter(Boolean) ?? [])],
      ...(resource.scopes_supported && { resourceScopes: resource.scopes_supported }),
    };
    if (selectedIssuer === undefined && choices.size > 1) {
      return { ...observed, issuers: [...choices.values()] };
    }
    const issuer = selectedIssuer ?? issuers[0]!;
    const location = issuerDiscoveryUrl(issuer);
    if (!choices.has(location)) {
      throw new ConnectionTemplateValidationError(
        "issuer",
        "Choose an issuer advertised by this protected resource.",
      );
    }
    const verified = await discoverMcpIssuer(issuer, transport);
    // The Console must submit the authorization server's exact issuer on save.
    choices.set(location, verified.issuer);
    const grant = sharedGrants.find(
      (group) =>
        group.issuer === verified.issuer &&
        observed.serverUrl === observed.resource &&
        group.servers.has(observed.serverUrl),
    );
    return {
      ...observed,
      ...verified,
      issuers: [...choices.values()],
      ...(grant && { sharedGrantGroup: grant.id }),
    };
  }
  return withOAuthTransport(
    "mcp",
    "metadata",
    discover,
    "The MCP metadata is invalid.",
    signal,
    options,
  );
}
