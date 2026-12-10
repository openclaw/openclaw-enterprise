import { createHash } from "node:crypto";
import {
  intersectCredentialRequests,
  type ConnectionTemplateValues,
  type ConnectionTemplateVersion,
  type OAuthClient,
  type PluginManualOAuthRequirements,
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

export function matchesPluginTemplate(
  requirements: PluginManualOAuthRequirements,
  template: ConnectionTemplateVersion,
): boolean {
  return (
    template.mode === "manual" &&
    requirements.endpoints.some(
      ({ issuer, authorizationUrl, tokenUrl }) =>
        issuer === template.issuer &&
        tokenUrl === template.tokenUrl &&
        (authorizationUrl === undefined || authorizationUrl === template.authorizationUrl),
    ) &&
    requirements.requests.some(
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
