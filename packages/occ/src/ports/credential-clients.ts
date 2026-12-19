import type {
  CredentialClient,
  GitHubAppInstallation,
  GitHubInstallationLimitChange,
  GitHubRepositoryChange,
  GitHubRepositoryPolicy,
  JwtBearerClient,
  JwtBearerClientSecretInstance,
} from "@openclaw-enterprise/contracts";

/** Private custody fields stay out of public Client metadata. */
type SigningClient = JwtBearerClient & {
  readonly template: JwtBearerClientSecretInstance["template"];
};
type OtherClient = Exclude<CredentialClient, JwtBearerClient> & { readonly template?: never };

export type StoredCredentialClient = (SigningClient | OtherClient) & {
  readonly tokenServiceInstanceId?: string;
  readonly githubOrigin?: string;
  /** The private store binds this Client to its original, nonempty set of token URLs. */
  readonly fixedTokenUrls?: true;
  readonly registrationRef?: Readonly<Record<string, string>>;
  readonly backendRef?: Readonly<Record<string, string>>;
};

export interface CredentialClientReadRepository {
  githubPolicy(
    clientId: string,
    installationId: string,
    includeUnassigned?: boolean,
  ): Promise<GitHubRepositoryPolicy>;
  list(): Promise<readonly Readonly<StoredCredentialClient>[]>;
  countNamespace(namespaceId: string): Promise<number>;
  find(id: string): Promise<Readonly<StoredCredentialClient> | undefined>;
  listCleanups(limit: number): Promise<readonly string[]>;
}

export interface CredentialClientRepository extends CredentialClientReadRepository {
  lockGitHubPolicy(): Promise<string>;
  advanceGitHubPolicy(): Promise<string>;
  githubAssignments(
    repositoryIds: readonly string[],
  ): Promise<readonly { clientId: string; installationId: string }[]>;
  setGitHubInstallations(
    clientId: string,
    approvals: readonly GitHubAppInstallation[],
  ): Promise<void>;
  setGitHubLimit(change: GitHubInstallationLimitChange): Promise<void>;
  setGitHubAssignments(
    clientId: string,
    installationId: string,
    change: GitHubRepositoryChange,
  ): Promise<void>;
  lock(id: string): Promise<Readonly<StoredCredentialClient> | undefined>;
  /** Discovery and edits can withdraw revisions. Lock affected Namespaces before the Client. */
  lockForGitHubReview(
    id: string,
    edit?: { namespaceIds: readonly string[] } | { repositoryIds: readonly string[] },
  ): Promise<Readonly<StoredCredentialClient> | undefined>;
  lockReservation(id: string): Promise<Readonly<StoredCredentialClient> | undefined>;
  publish(id: string, backendRef?: Readonly<Record<string, string>>): Promise<void>;
  /** Never turn a committed publication back into a failed reservation. */
  failRegistration(id: string, outcome: "no_write" | "unknown"): Promise<void>;
  /** Freeze publication and retain the observed orphan's immutable ID before any delete. */
  recordOrphan(id: string, backendRef: Readonly<Record<string, string>>): Promise<void>;
  lockForCleanup(
    id: string,
  ): Promise<{ client: Readonly<StoredCredentialClient>; published: boolean } | undefined>;
  deferCleanup(id: string, cleanupAfter: string): Promise<void>;
  /** Under the Namespace lock, transfer eligible failed reservations to teardown. */
  claimNamespaceCleanups(namespaceId: string): Promise<number>;
  lockNamespaceCleanups(namespaceId: string): Promise<readonly Readonly<StoredCredentialClient>[]>;
  create(
    client: StoredCredentialClient,
    cleanupAfter?: string,
  ): Promise<Readonly<StoredCredentialClient>>;
  /** False while an Agent draft, Source or pending OAuth consent still names the Client. */
  delete(id: string, retainForCleanup?: boolean): Promise<boolean>;
}
