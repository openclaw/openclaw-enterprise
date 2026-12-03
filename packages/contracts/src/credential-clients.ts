export type OAuthClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

interface CredentialClientRegistration {
  readonly id: string;
  readonly namespaceId?: string;
  readonly displayName: string;
  readonly createdAt: string;
}

/** An independent client registration for one OAuth issuer. */
export interface OAuthClient extends CredentialClientRegistration {
  readonly kind: "oauth2";
  readonly issuer: string;
  readonly clientId: string;
  /** Exact token endpoints this Client can use for code exchange and renewal. */
  readonly allowedTokenUrls: readonly string[];
  readonly tokenEndpointAuthMethod: OAuthClientAuthMethod;
}

export interface GitHubAppRegistration {
  readonly appId: string;
  readonly tokenUrl: string;
}

/** The signing key is used only within the selected TokenService. */
export interface GitHubAppClient extends CredentialClientRegistration {
  readonly kind: "github-app";
  readonly appId: string;
  /** Exact installation access token URLs authorized for this signing key. */
  readonly allowedTokenUrls: readonly string[];
}

export type CredentialClient = OAuthClient | GitHubAppClient;
