/** RFC 6749 section 3.3 scope-token grammar shared by the API and token exchange. */
export const oauthScopeTokenPattern = /^[\x21\x23-\x5b\x5d-\x7e]+$/u;
export function isOAuthScopeToken(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && oauthScopeTokenPattern.test(value);
}

/** A pending browser authorization, found by the SHA-256 of its `state` and consumed once. */
export interface ConnectionSession {
  readonly stateHash: string;
  readonly namespaceId: string;
  /** Server-private PKCE state, erased when the callback consumes the attempt. */
  readonly pkceVerifier: string;
  readonly selectedScopes: readonly string[];
  readonly sessionId: string;
  readonly redirectUri: string;
  readonly actorId: string;
  readonly connectionTemplateId: string;
  readonly connectionTemplateVersion: number;
  readonly oauthClientId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}
