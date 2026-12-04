import type {
  CredentialSourceReference,
  GitHubAppInstallationCredentialSource,
  GitHubAppInstallationScope,
  OAuthCredentialSource,
  GitHubAppSourceRegistrationInput,
  OAuthSourceRegistrationInput,
  StaticSourceRegistrationInput,
  StaticCredentialSource,
} from "@openclaw-enterprise/contracts";
import { ScopeViolationError } from "@openclaw-enterprise/occ";

function sourceMetadata(
  ref: CredentialSourceReference,
  name: string,
  credentialServiceInstanceId: string,
) {
  return {
    id: ref.id,
    namespaceId: ref.namespaceId,
    name,
    ownerCapability: "credential_service" as const,
    credentialServiceInstanceId,
  };
}

/** Each Driver sets createdAt when it saves the Source, after preparing its credential. */
export function buildStaticSource(
  input: StaticSourceRegistrationInput,
  ref: CredentialSourceReference,
  credentialServiceInstanceId: string,
): Omit<StaticCredentialSource, "createdAt"> {
  return {
    ...sourceMetadata(ref, input.name, credentialServiceInstanceId),
    type: "static",
    state: "ready",
    config: input.config,
    ...(input.connectionTemplateId === undefined
      ? {}
      : { connectionTemplateId: input.connectionTemplateId }),
  };
}

/** Both CredentialService owners record the same consent independently of where they keep the grant. */
export function buildOAuthSource(
  input: OAuthSourceRegistrationInput,
  ref: CredentialSourceReference,
  credentialServiceInstanceId: string,
  state: "ready" | "registering",
): OAuthCredentialSource {
  const common = {
    ...sourceMetadata(ref, input.name, credentialServiceInstanceId),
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
  credentialServiceInstanceId: string,
  scope: GitHubAppInstallationScope,
  state: "ready" | "registering",
): GitHubAppInstallationCredentialSource {
  return {
    ...sourceMetadata(ref, input.name, credentialServiceInstanceId),
    type: "github-app-installation",
    state,
    credentialClientId: input.credentialClientId,
    scope,
    createdAt: new Date().toISOString(),
  };
}
