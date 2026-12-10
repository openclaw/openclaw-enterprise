export type OAuthClientAuthMethod = "none" | "client_secret_basic" | "client_secret_post";

/** The built-in GitHub catalog can represent this many repositories in one policy. */
export const maxGitHubPolicyRepositories = 1000;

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

/** Team inference never uses browser consent or exports a Client secret. */
export interface InferenceClient extends CredentialClientRegistration {
  readonly kind: "oauth2-client-credentials";
  readonly issuerProfile: string;
  readonly namespaceId: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly allowedTokenUrls: readonly string[];
  readonly tokenEndpointAuthMethod: Exclude<OAuthClientAuthMethod, "none">;
}

export interface GitHubAppRegistration {
  readonly appId: string;
  readonly tokenUrl: string;
}

/** Verified facts shown at review. TokenService derives the URL from the trusted origin. */
export interface GitHubAppInstallation {
  readonly installationId: string;
  readonly accountId: string;
  readonly accountLogin: string;
  readonly accountType: "User" | "Organization";
  readonly permissions: Readonly<Record<string, string>>;
  readonly suspended: boolean;
  readonly tokenUrl: string;
}

export interface GitHubAppDiscovery {
  readonly appId: string;
  readonly appName: string;
  readonly installations: readonly GitHubAppInstallation[];
}

export interface GitHubDiscoveredRepository {
  readonly repositoryId: string;
  readonly repository: string;
}

export interface GitHubRepositoryDiscovery {
  readonly installation: GitHubAppInstallation;
  readonly repositories: readonly GitHubDiscoveredRepository[];
}

export interface GitHubNamespaceAccess {
  readonly namespaceId: string;
  readonly access: "read" | "write";
  readonly apiLimits?: { readonly pull_requests: "write" };
}

/** A Client edit replaces only this GitHub installation's grants for the repository. */
export interface GitHubRepositoryChange extends GitHubDiscoveredRepository {
  readonly namespaces: readonly GitHubNamespaceAccess[];
}

type GitHubRepositoryAccessLimit = "none" | "read" | "write";

export interface GitHubRepositoryLimit extends GitHubRepositoryChange {
  /** An absent maximum adds no restriction. An explicit "none" denies access. */
  readonly installationLimit?: GitHubRepositoryAccessLimit;
}

/** A separate administrator edit applies across Clients. Only null clears the maximum. */
export interface GitHubInstallationLimitChange extends GitHubDiscoveredRepository {
  readonly access: GitHubRepositoryAccessLimit | null;
}

export interface GitHubRepositoryPolicy {
  readonly version: string;
  readonly repositories: readonly GitHubRepositoryLimit[];
}

/** The signing key is used only within the selected TokenService. */
export interface GitHubAppClient extends CredentialClientRegistration {
  readonly kind: "github-app";
  readonly appId: string;
  /** Correlate a lost registration reply without letting the caller choose the store address. */
  readonly registrationId?: string;
  /** Absent for a configured Client. An empty list grants no installation access. */
  readonly installations?: readonly GitHubAppInstallation[];
  /** Exact installation access token URLs authorized for this signing key. */
  readonly allowedTokenUrls: readonly string[];
}

export type CredentialClient = OAuthClient | InferenceClient | GitHubAppClient;
