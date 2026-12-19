import type {
  CredentialClientSecretRegistration,
  JwtBearerClient,
  JwtBearerClientSecretInstance,
  OAuthClient,
  OAuthClientSecretInstance,
} from "@openclaw-enterprise/contracts";
import { ResourceStateConflictError } from "./errors.ts";
import type { StoredCredentialClient } from "./ports/credential-clients.ts";

function owner(client: StoredCredentialClient) {
  const tokenServiceInstanceId = client.tokenServiceInstanceId;
  if (!tokenServiceInstanceId) {
    throw new ResourceStateConflictError("This client has no private material.");
  }
  return {
    id: client.id,
    tokenServiceInstanceId,
    ...(client.namespaceId !== undefined && { namespaceId: client.namespaceId }),
    ...(client.registrationRef !== undefined && { registrationRef: client.registrationRef }),
    ...(client.backendRef !== undefined && { backendRef: client.backendRef }),
  };
}

export function oauthClientInstance(
  client: StoredCredentialClient & OAuthClient,
): OAuthClientSecretInstance {
  return { ...owner(client), kind: client.kind, issuer: client.issuer };
}

export function githubAppInstance(client: Extract<StoredCredentialClient, { kind: "github-app" }>) {
  return {
    ...owner(client),
    kind: client.kind,
    appId: client.appId,
  };
}

export function jwtBearerClientInstance(
  client: StoredCredentialClient & JwtBearerClient,
): JwtBearerClientSecretInstance {
  return {
    ...owner(client),
    kind: client.kind,
    issuer: client.issuer,
    ...(client.subject !== undefined && { subject: client.subject }),
    ...(client.keyId !== undefined && { keyId: client.keyId }),
    connectionTemplateId: client.connectionTemplateId,
    connectionTemplateVersion: client.connectionTemplateVersion,
    template: client.template,
  };
}

export function clientInstance(client: StoredCredentialClient) {
  if (client.kind === "oauth2-signing") {
    return jwtBearerClientInstance(client);
  }
  return client.kind === "oauth2" ? oauthClientInstance(client) : githubAppInstance(client);
}

export function clientRegistration(
  client: StoredCredentialClient,
): CredentialClientSecretRegistration {
  const allowedTokenUrls =
    client.kind === "oauth2-signing"
      ? [client.template.oauthMetadata.tokenUrl]
      : client.allowedTokenUrls;
  return { ...clientInstance(client), allowedTokenUrls };
}
