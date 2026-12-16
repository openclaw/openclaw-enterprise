import { registerClient } from "@modelcontextprotocol/client";
import {
  ConnectionTemplateValidationError,
  type ConnectionTemplateValues,
  type OAuthClientAuthMethod,
  type OAuthRefreshAttempt,
} from "@openclaw-enterprise/contracts";
import {
  discoverMcpIssuer,
  withOAuthTransport,
  type OAuthTransport,
  type OAuthTransportMode,
  type OAuthTransportOptions,
} from "./mcp-discovery.ts";

function transportMode(mode: ConnectionTemplateValues["mode"]): OAuthTransportMode {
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

/** Code exchange and registration must use the issuer and callback contract the admin reviewed. */
async function verifiedMcpIssuer(
  input: ConnectionTemplateValues,
  method: OAuthClientAuthMethod,
  transport: OAuthTransport,
) {
  const { observed, metadata } = await discoverMcpIssuer(input.issuer, transport);
  if (
    observed.issuer !== input.issuer ||
    observed.authorizationUrl !== input.authorizationUrl ||
    observed.tokenUrl !== input.tokenUrl ||
    !(observed.tokenEndpointAuthMethods ?? ["client_secret_basic"]).includes(method) ||
    (observed.authorizationResponseIssParameterSupported === true) !==
      (input.observed?.authorizationResponseIssParameterSupported === true)
  ) {
    invalidIssuer();
  }
  return metadata;
}

export function revalidateOAuthTokenEndpoint(
  input: ConnectionTemplateValues & { readonly tokenEndpointAuthMethod: OAuthClientAuthMethod },
  signal?: AbortSignal,
  options?: OAuthTransportOptions,
): Promise<void> {
  return withOAuthTransport(
    "mcp",
    "metadata",
    async (transport) => {
      await verifiedMcpIssuer(input, input.tokenEndpointAuthMethod, transport);
    },
    "The issuer returned invalid OAuth metadata.",
    signal,
    options,
  );
}

export function registerMcpClient(
  template: ConnectionTemplateValues,
  {
    redirectUri,
    tokenEndpointAuthMethod,
  }: { redirectUri: string; tokenEndpointAuthMethod: OAuthClientAuthMethod },
  signal: AbortSignal,
  options?: OAuthTransportOptions,
) {
  return withOAuthTransport(
    "mcp",
    "metadata",
    async (transport) => {
      const metadata = await verifiedMcpIssuer(template, tokenEndpointAuthMethod, transport);
      if (
        !metadata.registration_endpoint ||
        metadata.registration_endpoint !== template.observed?.registrationUrl
      ) {
        invalidIssuer();
      }
      // OCC needs a refresh token to save a connection after the code exchange.
      if (
        metadata.grant_types_supported &&
        !metadata.grant_types_supported.includes("refresh_token")
      ) {
        throw new ConnectionTemplateValidationError(
          "issuer",
          "The issuer does not advertise refresh token support.",
        );
      }
      const grants = ["authorization_code", "refresh_token"];
      const client = await registerClient(template.issuer, {
        metadata,
        fetchFn: transport.fetch,
        clientMetadata: {
          client_name: "OpenClaw Enterprise",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: tokenEndpointAuthMethod,
          grant_types: grants,
          response_types: ["code"],
          ...(template.scopes.length && { scope: template.scopes.join(" ") }),
        },
      });
      const accepted = client.grant_types;
      if (
        !client.redirect_uris.includes(redirectUri) ||
        (client.token_endpoint_auth_method ?? "client_secret_basic") !== tokenEndpointAuthMethod ||
        (accepted && !grants.every((grant) => accepted.includes(grant))) ||
        (client.response_types && !client.response_types.includes("code"))
      ) {
        throw new ConnectionTemplateValidationError(
          "clientId",
          "The issuer registered an incompatible OAuth client.",
        );
      }
      return {
        clientId: client.client_id,
        ...(client.client_secret !== undefined && { clientSecret: client.client_secret }),
      };
    },
    "The issuer could not register the client. Enter a preregistered client instead.",
    signal,
    options,
  );
}

/** The caller supplies the exact token URL and mode from the saved Template version. */
export function fetchOAuthTokenEndpoint(
  endpoint: Pick<ConnectionTemplateValues, "mode" | "tokenUrl">,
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
  registerClient: registerMcpClient,
  revalidate: revalidateOAuthTokenEndpoint,
  fetchToken: fetchOAuthTokenEndpoint,
};
