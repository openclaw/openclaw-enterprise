import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppInstallationScope,
  OAuthCredentialSource,
  SourceRegistrationInput,
  StaticCredentialSource,
} from "@openclaw-enterprise/contracts";
import { ScopeViolationError } from "@openclaw-enterprise/occ";

function sourceMetadata(
  ref: CredentialSourceReference,
  name: string,
  tokenServiceInstanceId: string,
) {
  return {
    id: ref.id,
    namespaceId: ref.namespaceId,
    name,
    ownerCapability: "token_service" as const,
    tokenServiceInstanceId,
  };
}

/** Each Driver sets createdAt when it saves the Source, after preparing its credential. */
export function buildStaticSource(
  input: Extract<SourceRegistrationInput, { type: "static" }>,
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
  input: Extract<SourceRegistrationInput, { type: "oauth2-refresh-token" }>,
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
  input: Extract<SourceRegistrationInput, { type: "github-app-installation" }>,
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
