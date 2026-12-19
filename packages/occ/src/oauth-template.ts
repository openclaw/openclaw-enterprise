import { createHash } from "node:crypto";
import {
  intersectCredentialRequests,
  isAuthorizationCodeTemplate,
  type CredentialSource,
  type OAuthTemplateMetadata,
  type ConnectionTemplateSettings,
  type OAuthConnectionTemplateVersion,
  type ConnectionTemplateVersion,
  type OAuthClient,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";

export const CONNECTION_CALLBACK_PATH = "/oauth/callback";

export function templateSourceType(template: ConnectionTemplateSettings) {
  if (template.mode !== "oauth") {
    return template.mode;
  }
  return isAuthorizationCodeTemplate(template) ? "oauth2-refresh-token" : "oauth2-jwt-bearer";
}

export function requiresSourceEnrollmentAdmin(type: CredentialSource["type"]) {
  return type === "gcp-workload-identity" || type === "oauth2-jwt-bearer";
}

/** The callback ID identifies the three public endpoint URLs, not a Client or credential. */
export function connectionCallbackPath({
  issuer,
  authorizationUrl,
  tokenUrl,
  useSharedCallback,
}: Pick<
  OAuthTemplateMetadata,
  "issuer" | "authorizationUrl" | "tokenUrl" | "useSharedCallback"
>): string {
  if (useSharedCallback) {
    return CONNECTION_CALLBACK_PATH;
  }
  const endpoints = JSON.stringify([issuer, authorizationUrl, tokenUrl]);
  const id = createHash("sha256").update(endpoints).digest().subarray(0, 16).toString("base64url");
  return CONNECTION_CALLBACK_PATH + "/" + id;
}

/** Resolve only the endpoints covered by this account's original choice of scopes. */
export function selectedMcpServers(
  version: OAuthConnectionTemplateVersion,
  scopes: readonly string[],
) {
  return version.oauthMetadata.mcpServers?.filter((row) =>
    row.scopes.some((scope) => scopes.includes(scope)),
  );
}

export function mcpDestinations(
  version: ConnectionTemplateSettings,
  servers: readonly { readonly serverUrl: string }[],
) {
  return version.destinations.filter((destination) =>
    servers.some(({ serverUrl }) => {
      const url = new URL(serverUrl);
      return (
        url.hostname === destination.host &&
        Number(url.port || 443) === destination.port &&
        url.pathname === destination.path
      );
    }),
  );
}

export function matchesPluginTemplate(
  requests: readonly DeploymentRequestMatch[],
  template: ConnectionTemplateVersion,
): boolean {
  return (
    isAuthorizationCodeTemplate(template) &&
    template.oauthMetadata.setup === "manual" &&
    requests.some(
      (request) => intersectCredentialRequests([request], template.destinations).length > 0,
    )
  );
}

export function matchesOAuthTemplate(
  client: OAuthClient,
  version: OAuthConnectionTemplateVersion,
): boolean {
  if (
    !version.oauthMetadata.configured ||
    client.issuer !== version.oauthMetadata.issuer ||
    !client.allowedTokenUrls.includes(version.oauthMetadata.tokenUrl)
  ) {
    return false;
  }
  if (version.oauthMetadata.setup === "manual") {
    return true;
  }
  // RFC 8414 defaults an omitted token endpoint authentication method list to Basic.
  return (
    !!version.oauthMetadata.observed &&
    (version.oauthMetadata.observed.tokenEndpointAuthMethods ?? ["client_secret_basic"]).includes(
      client.tokenEndpointAuthMethod,
    )
  );
}
