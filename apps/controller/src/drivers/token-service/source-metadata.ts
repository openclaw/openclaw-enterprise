import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppInstallationScope,
  OAuthCredentialSource,
  JwtBearerSource,
  JwtBearerSourceRegistrationInput,
  GitHubAppSourceRegistrationInput,
  OAuthSourceRegistrationInput,
  StaticSourceRegistrationInput,
  StaticCredentialSource,
} from "@openclaw-enterprise/contracts";
import {
  ScopeViolationError,
  ResourceStateConflictError,
  jwtBearerClientInstance,
  type PlatformReadView,
  type PlatformUnitOfWork,
} from "@openclaw-enterprise/occ";

function sourceMetadata(
  ref: CredentialSourceReference,
  name: string,
  tokenServiceInstanceId: string,
) {
  return {
    id: ref.id,
    namespaceId: ref.namespaceId,
    name,
    tokenServiceInstanceId,
  };
}

/** Only saved Client settings can authorize a service account exchange. */
export async function signingClient(
  view: PlatformReadView | PlatformUnitOfWork,
  input: JwtBearerSourceRegistrationInput | JwtBearerSource,
  tokenServiceInstanceId: string,
) {
  const store = view.credentialClients;
  const client =
    "lock" in store
      ? await store.lock(input.credentialClientId)
      : await store.find(input.credentialClientId);
  if (
    client?.kind !== "oauth2-signing" ||
    client.tokenServiceInstanceId !== tokenServiceInstanceId ||
    (client.namespaceId !== undefined && client.namespaceId !== input.namespaceId) ||
    client.connectionTemplateId !== input.connectionTemplateId ||
    ("connectionTemplateVersion" in input &&
      client.connectionTemplateVersion !== input.connectionTemplateVersion)
  ) {
    throw new ResourceStateConflictError("The signing Client is unavailable for this Source.");
  }
  return jwtBearerClientInstance(client);
}

export async function buildJwtBearerSource(
  view: PlatformReadView | PlatformUnitOfWork,
  input: JwtBearerSourceRegistrationInput,
  ref: CredentialSourceReference,
  tokenServiceInstanceId: string,
  state: "registering" | "ready",
) {
  const client = await signingClient(view, input, tokenServiceInstanceId);
  const source: JwtBearerSource = {
    ...sourceMetadata(ref, input.name, tokenServiceInstanceId),
    type: input.type,
    credentialClientId: client.id,
    connectionTemplateId: client.connectionTemplateId,
    connectionTemplateVersion: client.connectionTemplateVersion,
    state,
    createdAt: new Date().toISOString(),
  };
  return { source, client };
}

/** Each Driver sets createdAt when it saves the Source, after preparing its credential. */
export function buildStaticSource(
  input: StaticSourceRegistrationInput,
  ref: CredentialSourceReference,
  tokenServiceInstanceId: string,
): Omit<StaticCredentialSource, "createdAt"> {
  return {
    ...sourceMetadata(ref, input.name, tokenServiceInstanceId),
    type: "static",
    state: "ready",
    config: input.config,
    ...(input.connectionTemplateId === undefined
      ? {}
      : { connectionTemplateId: input.connectionTemplateId }),
  };
}

/** Both TokenService owners record the same consent independently of where they keep the grant. */
export function buildOAuthSource(
  input: OAuthSourceRegistrationInput,
  ref: CredentialSourceReference,
  tokenServiceInstanceId: string,
  state: "ready" | "registering",
): OAuthCredentialSource {
  const common = {
    ...sourceMetadata(ref, input.name, tokenServiceInstanceId),
    type: "oauth2-refresh-token" as const,
    state,
    createdAt: new Date().toISOString(),
  };
  const scopes = {
    requestedScopes: input.grant.requestedScopes,
    grantedScopes: input.grant.grantedScopes,
  };
  if (input.consent.kind === "connection_template") {
    if (!input.connectionTemplateId) {
      throw new ScopeViolationError("The OAuth Source requires its Connection Template.");
    }
    return {
      ...common,
      credentialClientId: input.credentialClientId,
      connectionTemplateId: input.connectionTemplateId,
      consent: { ...input.consent, ...scopes },
    };
  }
  return { ...common, consent: { ...input.consent, ...scopes } };
}

export function buildGitHubAppSource(
  input: GitHubAppSourceRegistrationInput,
  ref: CredentialSourceReference,
  tokenServiceInstanceId: string,
  scope: GitHubAppInstallationScope,
  state: "ready" | "registering",
): GitHubAppInstallationCredentialSource {
  return {
    ...sourceMetadata(ref, input.name, tokenServiceInstanceId),
    type: "github-app-installation",
    state,
    credentialClientId: input.credentialClientId,
    scope,
    createdAt: new Date().toISOString(),
  };
}
