import type {
  CredentialSourceReference,
  OAuthCredentialSource,
  SourceRegistrationInput,
} from "@openclaw-enterprise/contracts";
import { ScopeViolationError } from "@openclaw-enterprise/occ";

/** Both TokenService owners record the same consent independently of where they keep the grant. */
export function oauthSource(
  input: Extract<SourceRegistrationInput, { type: "oauth2-refresh-token" }>,
  ref: CredentialSourceReference,
  tokenServiceInstanceId: string,
  state: "ready" | "registering",
): OAuthCredentialSource {
  const common = {
    id: ref.id,
    namespaceId: ref.namespaceId,
    name: input.name,
    type: "oauth2-refresh-token" as const,
    ownerCapability: "token_service" as const,
    tokenServiceInstanceId,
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
      connectionTemplateId: input.connectionTemplateId,
      consent: { ...input.consent, ...scopes },
    };
  }
  return { ...common, consent: { ...input.consent, ...scopes } };
}
