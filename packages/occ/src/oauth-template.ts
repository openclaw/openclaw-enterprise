import { createHash } from "node:crypto";
import type { ConnectionTemplateValues, OAuthClient } from "@openclaw-enterprise/contracts";

export const CONNECTION_CALLBACK_PATH = "/oauth/callback";

export function requiresCallbackIssuer(version: ConnectionTemplateValues): boolean {
  return (
    version.mode === "mcp_discovery" &&
    version.observed?.authorizationResponseIssParameterSupported === true
  );
}

/** Versions that use the same exact authorization server endpoints can share a callback. */
export function connectionCallbackPath(version: ConnectionTemplateValues): string {
  if (requiresCallbackIssuer(version)) {
    return CONNECTION_CALLBACK_PATH;
  }
  const endpoints = JSON.stringify([version.issuer, version.authorizationUrl, version.tokenUrl]);
  const id = createHash("sha256").update(endpoints).digest().subarray(0, 16).toString("base64url");
  return CONNECTION_CALLBACK_PATH + "/" + id;
}

export function matchesOAuthTemplate(
  client: OAuthClient,
  version: ConnectionTemplateValues,
): boolean {
  if (
    !version.approved ||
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
