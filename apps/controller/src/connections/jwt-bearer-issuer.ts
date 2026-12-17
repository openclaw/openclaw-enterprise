import { createPrivateKey, randomUUID, sign } from "node:crypto";
import {
  isOAuthScopeToken,
  validateOAuthUrl,
  type JwtBearerClientSecretInstance,
} from "@openclaw-enterprise/contracts";
import { postOAuthGrant, ResourceStateConflictError } from "@openclaw-enterprise/occ";
import { isNonEmptyString, sha256Hex } from "@openclaw-enterprise/utils";

import { fetchOAuthTokenEndpoint } from "./oauth-issuer.ts";

function encode(value: object) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function assertion(
  client: JwtBearerClientSecretInstance,
  key: ReturnType<typeof createPrivateKey>,
) {
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "RS256", typ: "JWT", kid: client.keyId });
  const payload = encode({
    iss: client.issuer,
    aud: client.template.audience,
    ...(client.template.subjectMode === "client" && { sub: client.subject }),
    ...(client.template.scopePlacement === "jwt" &&
      client.template.scopes.length > 0 && { scope: client.template.scopes.join(" ") }),
    iat: now,
    exp: now + 300,
    jti: randomUUID(),
  });
  const unsigned = header + "." + payload;
  return unsigned + "." + sign("sha256", Buffer.from(unsigned), key).toString("base64url");
}

function signingKey(pem: string) {
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) {
      throw new Error();
    }
    return key;
  } catch {
    throw new ResourceStateConflictError("Invalid JWT Bearer signing key.");
  }
}

/** Bind both stores to the same approved identity, claims and destinations. */
export function jwtBearerAuthority(client: JwtBearerClientSecretInstance) {
  const { template } = client;
  return sha256Hex(
    JSON.stringify([
      client.issuer,
      client.subject,
      client.keyId,
      template.templateId,
      template.version,
      template.subjectMode,
      template.scopePlacement,
      template.tokenUrl,
      template.audience,
      template.scopes,
      template.destinations.map(({ host, port, path, methods }) => [host, port, path, methods]),
    ]),
  );
}

export function validateJwtBearerSettings(client: JwtBearerClientSecretInstance) {
  const { template } = client;
  if (
    template.type !== "oauth2" ||
    template.grantType !== "jwt_bearer" ||
    template.mode !== "manual" ||
    client.connectionTemplateId !== template.templateId ||
    client.connectionTemplateVersion !== template.version ||
    !isNonEmptyString(client.issuer) ||
    !isNonEmptyString(template.audience) ||
    !(template.subjectMode === "client"
      ? isNonEmptyString(client.subject)
      : template.subjectMode === "omit" && client.subject === undefined) ||
    (template.scopePlacement !== "jwt" && template.scopePlacement !== "form") ||
    !template.scopes.every(isOAuthScopeToken)
  ) {
    throw new ResourceStateConflictError("Invalid JWT Bearer Template approval.");
  }
  validateOAuthUrl("tokenUrl", template.tokenUrl);
}

export function validateJwtBearerClient(client: JwtBearerClientSecretInstance, privateKey: string) {
  validateJwtBearerSettings(client);
  return signingKey(privateKey);
}

/** Use the saved Client and its immutable Template for both first issuance and renewal. */
export async function issueJwtBearerToken(
  client: JwtBearerClientSecretInstance,
  privateKey: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const { template } = client;
  const key = validateJwtBearerClient(client, privateKey);
  const parameters = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: assertion(client, key),
  });
  if (template.scopePlacement === "form" && template.scopes.length) {
    parameters.set("scope", template.scopes.join(" "));
  }
  const { accessToken, grantedScopes, expiresAt } = await postOAuthGrant(
    parameters,
    template.scopes,
    signal,
    (init) => fetchOAuthTokenEndpoint(template, { init, attempt: undefined }),
  );
  // A fresh assertion renews the grant. Never retain a refresh token from the issuer.
  return { accessToken, grantedScopes, expiresAt };
}
