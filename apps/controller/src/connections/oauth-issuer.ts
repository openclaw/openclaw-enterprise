import {
  ConnectionTemplateValidationError,
  type ConnectionTemplateValues,
  type OAuthClientAuthMethod,
  type OAuthRefreshAttempt,
} from "@openclaw-enterprise/contracts";
import {
  discoverMcpIssuer,
  withOAuthTransport,
  type OAuthTransportMode,
  type OAuthTransportOptions,
} from "./mcp-discovery.ts";

type TokenEndpoint = Pick<ConnectionTemplateValues, "mode" | "tokenUrl">;

function transportMode(mode: TokenEndpoint["mode"]): OAuthTransportMode {
  if (mode === "mcp_discovery") {
    return "mcp";
  }
  if (mode === "manual") {
    return "manual";
  }
  return invalidIssuer();
}

function invalidIssuer(): never {
  throw new ConnectionTemplateValidationError(
    "issuer",
    "The issuer returned invalid OAuth metadata.",
  );
}

/** Recheck the saved MCP issuer before exchanging a code. */
export function revalidateOAuthTokenEndpoint(
  input: ConnectionTemplateValues & { readonly tokenEndpointAuthMethod: OAuthClientAuthMethod },
  signal?: AbortSignal,
  options?: OAuthTransportOptions,
): Promise<void> {
  return withOAuthTransport(
    "mcp",
    "metadata",
    async (transport) => {
      const metadata = await discoverMcpIssuer(input.issuer, transport);
      const methods = metadata.tokenEndpointAuthMethods ?? ["client_secret_basic"];
      if (
        metadata.issuer !== input.issuer ||
        metadata.authorizationUrl !== input.authorizationUrl ||
        metadata.tokenUrl !== input.tokenUrl ||
        !methods.includes(input.tokenEndpointAuthMethod) ||
        (metadata.authorizationResponseIssParameterSupported === true) !==
          (input.observed?.authorizationResponseIssParameterSupported === true)
      ) {
        invalidIssuer();
      }
    },
    "The issuer returned invalid OAuth metadata.",
    signal,
    options,
  );
}

/** The caller supplies the exact token URL and mode from the saved Template version. */
export function fetchOAuthTokenEndpoint(
  endpoint: TokenEndpoint,
  {
    init,
    attempt,
  }: { readonly init: RequestInit; readonly attempt: OAuthRefreshAttempt | undefined },
  options?: OAuthTransportOptions,
): Promise<Response> {
  if (
    init.method?.toUpperCase() !== "POST" ||
    !(typeof init.body === "string" || init.body instanceof URLSearchParams)
  ) {
    throw new Error("Invalid OAuth token request.");
  }
  return withOAuthTransport(
    transportMode(endpoint.mode),
    "token",
    ({ fetch }) => fetch(endpoint.tokenUrl, init),
    "The OAuth token endpoint returned an invalid response.",
    init.signal ?? undefined,
    options,
    attempt,
  );
}

export const oauthIssuerOperations = {
  revalidate: revalidateOAuthTokenEndpoint,
  fetchToken: fetchOAuthTokenEndpoint,
};
