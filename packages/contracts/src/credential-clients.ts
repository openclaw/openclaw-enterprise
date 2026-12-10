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
export interface EntraInferenceClient extends CredentialClientRegistration {
  readonly kind: "entra-inference";
  readonly namespaceId: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly allowedTokenUrls: readonly string[];
  readonly tokenEndpointAuthMethod: "client_secret_post";
}

const entraId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Azure public cloud only. Neither issuer nor token destination is caller-selectable. */
export function entraInferenceAuthority(tenantId: string, clientId: string) {
  if (
    typeof tenantId !== "string" ||
    typeof clientId !== "string" ||
    !entraId.test(tenantId) ||
    !entraId.test(clientId)
  ) {
    return undefined;
  }
  const tenant = "https://login.microsoftonline.com/" + tenantId.toLowerCase();
  return {
    clientId: clientId.toLowerCase(),
    issuer: tenant + "/v2.0",
    allowedTokenUrls: [tenant + "/oauth2/v2.0/token"],
    tokenEndpointAuthMethod: "client_secret_post" as const,
  };
}

/** Check the persisted identity again when handing it to the credential store. */
export function matchesEntraInferenceAuthority(
  client: Pick<EntraInferenceClient, "issuer" | "clientId" | "allowedTokenUrls">,
): boolean {
  const tenant = typeof client.issuer === "string" ? client.issuer.split("/")[3] : undefined;
  const expected = entraInferenceAuthority(tenant ?? "", client.clientId);
  return (
    expected !== undefined &&
    client.issuer === expected.issuer &&
    client.clientId === expected.clientId &&
    Array.isArray(client.allowedTokenUrls) &&
    client.allowedTokenUrls.length === 1 &&
    client.allowedTokenUrls[0] === expected.allowedTokenUrls[0]
  );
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

export type CredentialClient = OAuthClient | EntraInferenceClient | GitHubAppClient;
