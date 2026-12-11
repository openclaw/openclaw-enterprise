import type {
  AccessBinding,
  CredentialClient,
  CredentialSource,
  CredentialSourceReference,
  InferenceClient,
  InferenceClientGrant,
  InferenceCredentialSource,
  InferenceExchange,
  GitHubAppRepositorySelection,
  Namespace,
  OAuthCredentialSource,
  OAuthConnectionGrant,
  OAuthBuiltinCodexSourceConsent,
  OAuthTemplateSourceConsent,
} from "../../index.ts";
import type { Driver } from "../index.ts";

/** Public OAuth Clients use metadata only. The oauth2 entry covers confidential Clients. */
export type CredentialClientPurpose = CredentialClient["kind"] | "oauth2-public";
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
};

export type CredentialClientSecretInstance =
  | OAuthClientSecretInstance
  | GitHubAppClientSecretInstance
  | (CredentialClientSecretOwner &
      Pick<
        InferenceClient,
        "kind" | "namespaceId" | "issuer" | "clientId" | "issuerProfile" | "tokenEndpointAuthMethod"
      >);

/** Endpoint approval belongs to registration and stays fixed when the secret rotates. */
export type CredentialClientSecretRegistration = CredentialClientSecretInstance & {
  readonly allowedTokenUrls: readonly string[];
};

export type CredentialClientRecoveryMode = "cleanup" | "teardown" | "confirm";
type CredentialClientRecoveryResult =
  "removed" | "pending" | { readonly observedRef: Readonly<Record<string, string>> };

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

interface SourceRegistration {
  readonly namespaceId: string;
  readonly name: string;
}

export interface StaticSourceRegistrationInput extends SourceRegistration {
  readonly type: "static";
  readonly credentialClientId?: never;
  readonly secret: string;
  readonly lifecycleConfig: SourceLifecycleConfig;
  readonly config: SourceConfig;
  readonly connectionTemplateId?: string;
}

type RecordedConsentFields =
  "revocationRequestedBy" | "revokedAt" | "requestedScopes" | "grantedScopes";

interface OAuthSourceRegistration extends SourceRegistration {
  readonly type: "oauth2-refresh-token";
  readonly grant: OAuthConnectionGrant;
}

interface TemplateOAuthSourceRegistrationInput extends OAuthSourceRegistration {
  readonly credentialClientId: CredentialClient["id"];
  readonly connectionTemplateId: string;
  readonly consent: Omit<OAuthTemplateSourceConsent, RecordedConsentFields>;
}

interface BuiltinCodexSourceRegistrationInput extends OAuthSourceRegistration {
  readonly credentialClientId?: never;
  readonly connectionTemplateId?: never;
  readonly consent: Omit<OAuthBuiltinCodexSourceConsent, RecordedConsentFields>;
}

export type OAuthSourceRegistrationInput =
  TemplateOAuthSourceRegistrationInput | BuiltinCodexSourceRegistrationInput;

export interface GitHubAppSourceRegistrationInput extends SourceRegistration {
  readonly type: "github-app-installation";
  readonly credentialClientId: CredentialClient["id"];
  readonly scope: GitHubAppRepositorySelection;
  /** Retire a deployment Source after its last use. */
  readonly deployment: boolean;
  /** Recheck the reviewed policy version before publishing a Console-managed Source. */
  readonly policyVersion?: string;
}

export type SourceRegistrationInput =
  StaticSourceRegistrationInput | OAuthSourceRegistrationInput | GitHubAppSourceRegistrationInput;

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

type InferencePlacement = Pick<
  InferenceCredentialSource["enrollment"],
  "backendId" | "storeIdentity" | "workspace" | "workspaceId"
>;

type InferenceProfileReceipt = InferencePlacement & {
  readonly sourceId: string;
  readonly requestId: string;
  readonly profileName: string;
  readonly profileVersion: string;
};

type InferenceProviderReceipt = InferenceProfileReceipt & {
  readonly providerId: string;
  readonly providerVersion: string;
};

/** No secret access. A reply must prove the original request, generation and exclusive placement.
 * Never retry, adopt an existing object or compensate by name. */
interface InferenceEnrollment {
  /**
   * Only the qualified TokenService/Proxy pair may implement this. Read the
   * current successful app exchange from its owner. Prove both client receipts,
   * the original exclusive operator-managed Profile and Provider generations,
   * and the saved grant. No mint, renewal, name lookup or material export.
   * Unknown, retired, superseded and failed exchanges have no proof.
   */
  readonly exchange?: {
    readonly maxLifetimeSeconds: number;
    readonly skewSeconds: number;
    current(
      source: InferenceCredentialSource,
      client: CredentialClientSecretRegistration,
      signal: AbortSignal,
    ): Promise<
      | {
          readonly sourceId: string;
          readonly enrollment: Omit<InferenceCredentialSource["enrollment"], "firstMint">;
          readonly grant: InferenceClientGrant;
          readonly client: CredentialClientSecretRegistration;
          /** Generation increases on replacement. Time starts at the original request. */
          readonly exchange: InferenceExchange;
          readonly expiresInSeconds: number;
        }
      | undefined
    >;
  };
  /**
   * Verify both locked Client receipts and the grant without provisioning.
   * Return the exact activated Token Service store identity. Refuse unsupported pairs.
   */
  placement(
    namespace: Namespace,
    grant: InferenceClientGrant,
    signal: AbortSignal,
    client: CredentialClientSecretRegistration,
  ): Promise<InferencePlacement | undefined>;
  importProfile(
    source: InferenceCredentialSource,
    signal: AbortSignal,
  ): Promise<InferenceProfileReceipt>;
  createEmptyProvider(
    source: InferenceCredentialSource,
    signal: AbortSignal,
  ): Promise<InferenceProviderReceipt>;
  /**
   * Read-only proof for the original request, caller, payload and Workspace incarnation.
   * An unknown or expired result is undefined. Never replay a mutation to obtain this proof.
   */
  lookupCreation?(
    source: InferenceCredentialSource,
    part: "profile" | "provider",
    signal: AbortSignal,
  ): Promise<InferenceProfileReceipt | InferenceProviderReceipt | undefined>;
}

/** The selected owner creates and maintains CredentialSources and their usable credentials. */
export interface TokenServiceDriver extends Omit<Driver, "capability"> {
  readonly capability: "token_service";
  /** An absent purpose does not support client registration at any scope. */
  readonly clientScopes: TokenServiceClientScopes;
  readonly inferenceEnrollment?: InferenceEnrollment;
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
    mode: CredentialClientRecoveryMode,
    signal: AbortSignal,
  ): Promise<CredentialClientRecoveryResult>;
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
