import type {
  AccessBinding,
  CredentialClient,
  GitHubAppDiscovery,
  GitHubAppInstallation,
  GitHubAppRegistration,
  GitHubDiscoveredRepository,
  GitHubRepositoryDiscovery,
  CredentialSource,
  CredentialSourceReference,
  Namespace,
  OAuthCredentialSource,
  OAuthConnectionGrant,
  OAuthBuiltinCodexSourceConsent,
  OAuthTemplateSourceConsent,
} from "../../index.ts";
import type { Driver } from "../index.ts";

export type CredentialClientPurpose = CredentialClient["kind"];
export type CredentialClientScope = "installation" | "namespace";
export type TokenServiceClientScopes = Readonly<
  Partial<Record<CredentialClientPurpose, readonly CredentialClientScope[]>>
>;

type CredentialClientSecretOwner = Pick<CredentialClient, "id" | "namespaceId"> & {
  readonly tokenServiceInstanceId: string;
  /** Private store identity reserved before the single registration attempt. */
  readonly registrationRef?: Readonly<Record<string, string>>;
  /** Private object identity pinned at publication or before deleting an observed orphan. */
  readonly backendRef?: Readonly<Record<string, string>>;
};

/** OAuth material belongs to the exact client registration and issuer. */
export type OAuthClientSecretInstance = CredentialClientSecretOwner & {
  readonly kind: "oauth2";
  readonly issuer: string;
};

/** GitHub App signing material is used by its issuer inside TokenService. */
export type GitHubAppClientSecretInstance = CredentialClientSecretOwner & {
  readonly kind: "github-app";
  readonly appId: string;
  /** The immutable GitHub origin for a live registration. */
  readonly origin?: string;
};

type GitHubDiscoveryClient = GitHubAppClientSecretInstance & {
  readonly origin: string;
  readonly allowedTokenUrls: readonly string[];
};

/** Only a complete GitHub observation can invalidate an existing approval. */
export class GitHubInstallationChangedError extends Error {
  readonly installation: GitHubAppInstallation | undefined;
  constructor(installation?: GitHubAppInstallation) {
    super("GitHub no longer confirms the approved installation. Review its access.");
    this.installation = installation;
  }
}

/** Refuse the request. Only individually verified losses can narrow existing access. */
export class GitHubRepositoryDiscoveryError extends Error {
  readonly reason: "cleanup" | "incomplete";
  readonly removed: readonly GitHubDiscoveredRepository[];
  constructor(
    reason: "cleanup" | "incomplete",
    removed: readonly GitHubDiscoveredRepository[] = [],
  ) {
    super(
      reason === "cleanup"
        ? "A temporary GitHub discovery token may remain valid until it expires."
        : "GitHub repository discovery was incomplete.",
    );
    this.reason = reason;
    this.removed = removed;
  }
}

export type CredentialClientSecretInstance =
  OAuthClientSecretInstance | GitHubAppClientSecretInstance;

/** Endpoint approval belongs to registration and stays fixed when the secret rotates. */
export type CredentialClientSecretRegistration = CredentialClientSecretInstance & {
  readonly allowedTokenUrls: readonly string[];
};

/** A credential store instance retains its identity across ordinary restarts and redeployments. */
export interface TokenServiceSourceInstance<
  Ref extends CredentialSourceReference = CredentialSourceReference,
> {
  readonly sourceRef: Ref;
  readonly tokenServiceInstanceId: string;
}

/** Only the selected owner's adapter interprets its reviewed source type and lifecycle fields. */
export interface SourceLifecycleConfig {
  readonly settings: Readonly<Record<string, string>>;
}

type SourceConfig = Readonly<Record<string, string>>;

export type SourceRegistrationInput =
  | {
      readonly type: "static";
      readonly namespaceId: string;
      readonly name: string;
      readonly secret: string;
      readonly lifecycleConfig: SourceLifecycleConfig;
      readonly config: SourceConfig;
      readonly connectionTemplateId?: string;
    }
  | ({
      readonly type: "oauth2-refresh-token";
      readonly namespaceId: string;
      readonly name: string;
      readonly grant: OAuthConnectionGrant;
    } & (
      | {
          readonly connectionTemplateId: string;
          readonly consent: Omit<
            OAuthTemplateSourceConsent,
            "revocationRequestedBy" | "revokedAt" | "requestedScopes" | "grantedScopes"
          >;
        }
      | {
          readonly connectionTemplateId?: never;
          readonly consent: Omit<
            OAuthBuiltinCodexSourceConsent,
            "revocationRequestedBy" | "revokedAt" | "requestedScopes" | "grantedScopes"
          >;
        }
    ))
  | {
      readonly type: "github-app-installation";
      readonly namespaceId: string;
      readonly name: string;
      readonly clientId: string;
      readonly repositoryRefs: readonly string[];
      /** Required when the Installation manages repository access in OCC. */
      readonly installationId?: string;
      /** Recheck the reviewed policy version before publishing a live Source. */
      readonly policyVersion?: string;
      /** Present only when deployment enrolls the Source. Constrain issuance and retire it after last use. */
      readonly deploymentPermissions?: Readonly<Record<string, string>>;
    };

export type SourceUpdate =
  | {
      readonly secret: string;
      readonly lifecycleConfig?: SourceLifecycleConfig;
    }
  | {
      readonly lifecycleConfig: SourceLifecycleConfig;
      readonly secret?: string;
    };

export interface ResolvedCredential {
  readonly credential: string;
  /** Required when the resolved value is pushed to a delivery resource. */
  readonly version?: string;
  readonly expiresAt?: string;
}

export interface CredentialRefreshStatus {
  readonly state: "pending" | "ready" | "failed";
  readonly expiresAt?: string;
  readonly nextRefreshAt?: string;
  readonly lastRefreshAt?: string;
  /** Implementation-owned identifier, never provider-controlled text. */
  readonly failureCode?: string;
  readonly recoveryAction?: "retry" | "reauthorize" | "fix_configuration" | "investigate";
}

export interface SourceRefreshOperation extends TokenServiceSourceInstance<CredentialSourceReference> {
  readonly operationId: string;
}

export interface CredentialSourceDeviceAuthorization {
  readonly verificationUrl: string;
  readonly userCode: string;
  readonly expiresAt: string;
  readonly intervalSeconds: number;
  /** Opaque issuer-owned login handle; never an access or refresh token. */
  readonly privateState: string;
}

/** Trusted enrollment context selected by the authorized control-plane login flow. */
export interface TokenServiceDeviceAuthorizationContext {
  readonly namespaceId: string;
  readonly ownerPrincipalId: string;
  readonly harnessId: string;
}

/** A ready poll has finished external enrollment. Its Source may still await OCC publication. */
export type TokenServiceDeviceAuthorizationResult =
  | { readonly status: "pending" }
  | { readonly status: "ready"; readonly source: OAuthCredentialSource };

/** The selected owner creates and maintains CredentialSources and their usable credentials. */
export interface TokenServiceDriver extends Omit<Driver, "capability"> {
  readonly capability: "token_service";
  /** An absent purpose does not support client registration at any scope. */
  readonly clientScopes: TokenServiceClientScopes;
  /** The configured App and exact signing destination, when registration is available. */
  readonly githubAppRegistration?: GitHubAppRegistration | undefined;
  /** Where the selected Driver stores a registered App key. Does not prove read access. */
  readonly githubAppCustody?: "occ" | "openshell" | undefined;
  /** Verify the App. Return every installation, or inspect the specified selections on Save. */
  listGitHubInstallations?(
    app: { readonly appId: string; readonly privateKey: string } | GitHubDiscoveryClient,
    signal: AbortSignal,
    installationIds?: readonly string[],
  ): Promise<GitHubAppDiscovery>;
  /** Verify one approved installation. Confirm missing assignments directly before
   * reporting their absence. Pages can shift even when the total stays the same. */
  listGitHubRepositories?(
    client: GitHubDiscoveryClient,
    installation: GitHubAppInstallation,
    signal: AbortSignal,
    assigned?: readonly GitHubDiscoveredRepository[],
  ): Promise<GitHubRepositoryDiscovery>;
  /** Identify the store without writing material. Supply recoverClientSecret for these reservations. */
  prepareClientSecret?(
    client: CredentialClientSecretRegistration,
    secret: string,
    signal: AbortSignal,
    /** Locked placement for a Namespace-scoped Client. */
    namespace?: Readonly<Namespace>,
  ): Promise<Readonly<Record<string, string>>>;
  /** Write to the reserved store. Return the receipt unless the Client itself determines its address. */
  registerClientSecret(
    client: CredentialClientSecretRegistration,
    secret: string,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, string>> | void>;
  /**
   * Clean up a never-published registration without revealing or adopting its value.
   * Before deleting an observed orphan, return its immutable identity. OCC commits
   * it as backendRef on the hidden row and re-enters recovery under a fresh lock.
   * Only delete the matching object. A later absence can then confirm deletion.
   * In cleanup mode, report removed only when no late write can recreate the secret.
   * During Namespace teardown, remove owned orphans before participant cleanup. Pending
   * permits teardown to fence outstanding writes. Throw on conflicting ownership.
   * In confirm mode, verify the original store is gone before Compute can finish.
   */
  recoverClientSecret?(
    client: CredentialClientSecretInstance,
    mode: "cleanup" | "teardown" | "confirm",
    signal: AbortSignal,
  ): Promise<"removed" | "pending" | { readonly observedRef: Readonly<Record<string, string>> }>;
  updateClientSecret(
    client: CredentialClientSecretInstance,
    secret: string,
    signal: AbortSignal,
  ): Promise<void>;
  resolveClientSecret(client: OAuthClientSecretInstance, signal: AbortSignal): Promise<string>;
  removeClientSecret(client: CredentialClientSecretInstance, signal: AbortSignal): Promise<void>;
  startDeviceAuthorization?(
    context: TokenServiceDeviceAuthorizationContext,
    signal: AbortSignal,
  ): Promise<CredentialSourceDeviceAuthorization>;
  pollDeviceAuthorization?(
    context: TokenServiceDeviceAuthorizationContext,
    privateState: string,
    beforeCreate: () => Promise<void>,
    signal: AbortSignal,
  ): Promise<TokenServiceDeviceAuthorizationResult>;
  /**
   * After external OAuth enrollment succeeds, a Driver may return a persisted
   * registering Source. OCC publishes it with the audit event and any owner
   * binding. Keep delivery disabled until the stored Source is ready.
   */
  createSource(input: SourceRegistrationInput, signal: AbortSignal): Promise<CredentialSource>;
  updateSource(
    source: TokenServiceSourceInstance,
    update: SourceUpdate,
    signal: AbortSignal,
  ): Promise<CredentialSource>;
  resolveCredential(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<ResolvedCredential>;
  forceRefresh(
    source: TokenServiceSourceInstance<CredentialSourceReference>,
    signal: AbortSignal,
  ): Promise<SourceRefreshOperation>;
  getRefreshStatus(
    operation: SourceRefreshOperation,
    signal: AbortSignal,
  ): Promise<CredentialRefreshStatus>;
  removeSource(
    source: TokenServiceSourceInstance,
    signal: AbortSignal,
  ): Promise<readonly AccessBinding[]>;
}
