import type {
  CredentialClientSecretRegistration,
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

export function clientInstance(client: StoredCredentialClient) {
  if (client.kind === "oauth2-client-credentials") {
    return {
      ...owner(client),
      kind: client.kind,
      namespaceId: client.namespaceId,
      issuerProfile: client.issuerProfile,
      tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
      issuer: client.issuer,
      clientId: client.clientId,
    };
  }
  return client.kind === "oauth2" ? oauthClientInstance(client) : githubAppInstance(client);
}

export function clientRegistration(
  client: StoredCredentialClient,
): CredentialClientSecretRegistration {
  return { ...clientInstance(client), allowedTokenUrls: client.allowedTokenUrls };
}
