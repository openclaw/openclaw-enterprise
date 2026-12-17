import { createHash } from "node:crypto";
import {
  intersectCredentialRequests,
  type ConnectionTemplateValues,
  type ConnectionTemplateVersion,
  type OAuthClient,
  type DeploymentRequestMatch,
} from "@openclaw-enterprise/contracts";

export const CONNECTION_CALLBACK_PATH = "/oauth/callback";

/** Versions that use the same exact authorization server endpoints can share a callback. */
export function connectionCallbackPath(version: ConnectionTemplateValues): string {
  if (version.useSharedCallback) {
    return CONNECTION_CALLBACK_PATH;
  }
  const endpoints = JSON.stringify([version.issuer, version.authorizationUrl, version.tokenUrl]);
  const id = createHash("sha256").update(endpoints).digest().subarray(0, 16).toString("base64url");
  return CONNECTION_CALLBACK_PATH + "/" + id;
}

/** Resolve only the endpoints covered by this account's original choice of scopes. */
export function selectedMcpServers(version: ConnectionTemplateValues, scopes: readonly string[]) {
  return version.mcpServers?.filter((row) => row.scopes.some((scope) => scopes.includes(scope)));
}

export function mcpDestinations(
  version: ConnectionTemplateValues,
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
    template.mode === "manual" &&
    template.grantType !== "jwt_bearer" &&
    requests.some(
      (request) => intersectCredentialRequests([request], template.destinations).length > 0,
    )
  );
}

export function matchesOAuthTemplate(
  client: OAuthClient,
  version: ConnectionTemplateValues,
): boolean {
  if (
    !version.configured ||
    client.issuer !== version.issuer ||
    !client.allowedTokenUrls.includes(version.tokenUrl)
  ) {
    return false;
  }
  if (version.mode === "manual") {
    return true;
  }
  // RFC 8414 defaults an omitted token endpoint authentication method list to Basic.
  return (
    !!version.observed &&
    (version.observed.tokenEndpointAuthMethods ?? ["client_secret_basic"]).includes(
      client.tokenEndpointAuthMethod,
    )
  );
}
