import { randomUUID, sign, type KeyObject } from "node:crypto";
import {
  isOAuthScopeToken,
  validateOAuthUrl,
  type JwtBearerClientSecretInstance,
} from "@openclaw-enterprise/contracts";
import {
  parseJwtBearerSigningKey,
  postOAuthGrant,
  ResourceStateConflictError,
} from "@openclaw-enterprise/occ";
import { isNonEmptyString, sha256Hex } from "@openclaw-enterprise/utils";

import { fetchOAuthTokenEndpoint } from "./oauth-issuer.ts";

function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function assertion(client: JwtBearerClientSecretInstance, key: KeyObject) {
  const { oauthMetadata } = client.template;
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "RS256", typ: "JWT", kid: client.keyId });
  const payload = encode({
    iss: client.issuer,
    aud: oauthMetadata.audience,
    ...(oauthMetadata.subjectMode === "client" && { sub: client.subject }),
    ...(oauthMetadata.scopePlacement === "jwt" &&
      oauthMetadata.scopes.length > 0 && { scope: oauthMetadata.scopes.join(" ") }),
    iat: now,
    exp: now + 300,
    jti: randomUUID(),
  });
  const unsigned = header + "." + payload;
  return unsigned + "." + sign("sha256", Buffer.from(unsigned), key).toString("base64url");
}

export function jwtBearerSigningKey(pem: string) {
  const key = parseJwtBearerSigningKey(pem);
  if (!key) {
    throw new ResourceStateConflictError("Invalid JWT Bearer signing key.");
  }
  return key;
}

/** Bind both stores to the same approved identity, claims and destinations. */
export function jwtBearerAuthority(client: JwtBearerClientSecretInstance) {
  const { oauthMetadata } = client.template;
  return sha256Hex(
    JSON.stringify([
      client.issuer,
      client.subject,
      client.keyId,
      client.template.templateId,
      client.template.version,
      oauthMetadata.subjectMode,
      oauthMetadata.scopePlacement,
      oauthMetadata.tokenUrl,
      oauthMetadata.audience,
      oauthMetadata.scopes,
      client.template.destinations.map(({ host, port, path, methods }) => [
        host,
        port,
        path,
        methods,
      ]),
    ]),
  );
}

export function validateJwtBearerSettings(client: JwtBearerClientSecretInstance) {
  const { oauthMetadata } = client.template;
  if (
    client.template.mode !== "oauth" ||
    oauthMetadata.grantType !== "jwt_bearer" ||
    client.connectionTemplateId !== client.template.templateId ||
    client.connectionTemplateVersion !== client.template.version ||
    !isNonEmptyString(client.issuer) ||
    !isNonEmptyString(oauthMetadata.audience) ||
    !(oauthMetadata.subjectMode === "client"
      ? isNonEmptyString(client.subject)
      : oauthMetadata.subjectMode === "omit" && client.subject === undefined) ||
    (oauthMetadata.scopePlacement !== "jwt" && oauthMetadata.scopePlacement !== "form") ||
    !oauthMetadata.scopes.every(isOAuthScopeToken)
  ) {
    throw new ResourceStateConflictError("Invalid JWT Bearer Template approval.");
  }
  validateOAuthUrl("tokenUrl", oauthMetadata.tokenUrl);
}

export function validateJwtBearerClient(client: JwtBearerClientSecretInstance, privateKey: string) {
  validateJwtBearerSettings(client);
  return jwtBearerSigningKey(privateKey);
}

/** Use the saved Client and its immutable Template for both first issuance and renewal. */
export async function issueJwtBearerToken(
  client: JwtBearerClientSecretInstance,
  privateKey: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { oauthMetadata } = client.template;
  const key = validateJwtBearerClient(client, privateKey);
  const parameters = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: assertion(client, key),
  });
  if (oauthMetadata.scopePlacement === "form" && oauthMetadata.scopes.length) {
    parameters.set("scope", oauthMetadata.scopes.join(" "));
  }
  const { accessToken, grantedScopes, expiresAt } = await postOAuthGrant(
    parameters,
    oauthMetadata.scopes,
    signal,
    (init) => fetchOAuthTokenEndpoint(oauthMetadata, { init, attempt: undefined }),
  );
  // A fresh assertion renews the grant. Never retain a refresh token from the issuer.
  return { accessToken, grantedScopes, expiresAt };
}
