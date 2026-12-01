import { Type } from "typebox";
import { Check } from "typebox/value";
import { requestCovered, validateMatches } from "../../deployment-request-match.ts";
import type {
  CredentialProxyBinding,
  CredentialProxyExchange,
  EgressExchangeOwner,
} from "../../credential-proxy-exchange.ts";
import type {
  CredentialDeploymentConfiguration,
  CredentialDeploymentReadiness,
  CredentialDeploymentRef,
  CredentialDeploymentTarget,
  CredentialInjectionPolicy,
  CredentialProjection,
  CredentialProxyRouting,
  DeploymentCredentialBinding,
  NetworkAccessPolicy,
} from "../../credential-deployment.ts";
import { repositoryGitDeliveryProfile } from "../repo/index.ts";
import type { ResolvedCredential } from "../token-service/index.ts";

export { repositoryGitDeliveryProfile } from "../repo/index.ts";
import type {
  ProtectedRepositoryGitAuthority,
  RepositoryGitBinding,
} from "../../protected-repository-git.ts";
import type {
  CredentialFreeEgressSource,
  CredentialFreeMetadataGrant,
  NoMaterialSelection,
} from "../../credential-free-metadata.ts";
import type { GitHubMetadataGrant } from "../../prepared-github-egress.ts";
import type {
  PreparedTokenGrant,
  PreparedTokenSource,
  PreparedTokenEvidence,
} from "../../prepared-token.ts";
import type { Driver, DriverRegistrationRef } from "../index.ts";
import type {
  AgentRevision,
  LegacyCredentialSource,
  CredentialSourceReference,
  CredentialSourceType,
  HarnessAuthSnapshot,
  Namespace,
  RepositoryRevisionState,
  Secret,
  SecretReference,
} from "../../index.ts";

/** Configuration generations never advance merely because Secret material rotates. */
export interface EgressRef {
  readonly id: string;
  readonly generation: number;
}

export interface EgressSourceKey {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly source: EgressRef;
  readonly backend: EgressRef;
  readonly provider: EgressRef;
}

/** Only live static inputs are admitted by the first protected implementation. */
export interface StaticEgressSource {
  readonly key: EgressSourceKey;
  readonly schemaVersion: 1;
  readonly adoption: "live";
  readonly materialRefId: string;
  readonly secret: SecretReference;
  readonly secretDriver: EgressRef;
  readonly sender: EgressRef;
  readonly resolver: EgressRef;
  /** Zero retention: every operation reads the authoritative selected store. */
  readonly retention: "none";
}

export type ProtectedEgressSource =
  StaticEgressSource | PreparedTokenSource | CredentialFreeEgressSource;

export interface VersionedSecretValue {
  readonly value: string;
  readonly version: string;
  readonly authoritativeObservedAt: string;
  readonly expiresAt?: string;
}

/** Cancellation and the absolute bound for one credential read. */
export interface CredentialReadLifetime {
  readonly signal: AbortSignal;
  readonly deadlineAt: string;
}

/** Trusted Resolver-only input; values never become workload projections. */
export interface CredentialInputRead {
  readonly secret: Readonly<Secret>;
  readonly lifetime: CredentialReadLifetime;
  readonly retention: "none";
}

export interface EgressExecution {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly servicePrincipalId: string;
  readonly revisionId: string;
  readonly executionId: string;
}

export interface InferenceGrant {
  readonly kind: "inference";
  readonly models: readonly string[];
  readonly providerTools: "none";
}

export interface EgressBinding {
  readonly binding: EgressRef;
  readonly execution: EgressExecution;
  readonly source: EgressSourceKey;
  readonly grant:
    InferenceGrant | GitHubMetadataGrant | CredentialFreeMetadataGrant | PreparedTokenGrant;
  readonly grantHash: string;
  readonly isolationId: string;
}

export interface EgressRoute {
  readonly route: EgressRef;
  readonly binding: EgressBinding;
  readonly origin: string;
  readonly path: string;
  readonly method: "POST" | "GET";
  readonly operationPolicy: EgressRef;
  readonly responsePolicy: EgressRef;
  readonly deadlineMs: number;
}

export interface ProxyPlan {
  readonly id: string;
  readonly generation: number;
  readonly execution: EgressExecution;
  readonly sandboxDriverId: string;
  readonly egressDriverId: string;
  /** Present on every v3 admission; v2 retains the exact capability IDs recorded at admission. */
  readonly driver?: DriverRegistrationRef;
  /** Capability required by this admission, including after process restart. */
  readonly policyReductionVersion?: 1 | 2;
  /** Protected Git v4–v7 and v9: the repository or installation grant, independent of sender and grant duration. */
  readonly repositoryGit?: RepositoryRevisionState;
  /** v4/v7 are exact dispatch; v5 requires online authorization; v6 records an observed request hook.
   * Native Git requires finite authorization by the deployed network policy. */
  readonly repositoryGitAuthorization?:
    "online-request" | "request-hook-observed" | "network-policy";
  /** The Harness model attachment independently admitted by the Credential Gateway. */
  readonly harnessCredentialSource?: Extract<
    HarnessAuthSnapshot,
    { method: "credential_source"; credentialGatewayId: string }
  >;
  readonly routes: readonly EgressRoute[];
}

/**
 * Stable recipient observed by the installed Driver, in the same enforcement evidence as its
 * execution instance and sender guarantee. Provider and supervisor connection versions may rotate.
 */
export const repositoryGitRecipientFields = Object.freeze([
  "providerId",
  "attachmentEpoch",
  "processInstanceId",
  "networkInstanceId",
] as const);
export type RepositoryGitRecipient = Readonly<
  Record<"providerId" | "attachmentEpoch", string> & {
    /** Exact-dispatch and observed-hook recipients pin a process. Online authorization may
     * instead bind the ongoing Sandbox execution, with current runtime readiness checked separately. */
    processInstanceId?: string;
    networkInstanceId?: string;
    /** Absent on the original repository Git wire. Installation scope needs positive evidence. */
    deliveryProfile?: "github_installation" | "github_repository";
    /** v5 requires online authorization before injection for every new request. In v6 we
     * observed that hook at startup; a trusted operator could subsequently make stock skip it.
     * Both require verified TLS, a dedicated fresh recipient, and no bypass in the admitted
     * configuration. An already authorized request may finish. v4 enforces exact send start. */
    authorization?: NonNullable<ProxyPlan["repositoryGitAuthorization"]>;
    /** Signed launch identity for a deployment-scoped network grant. */
    nativeStartupId?: string;
    /** Per-start denial, present only in the explicitly admitted preview. */
    observedHook?: Readonly<{ startupId: string; observationId: string }>;
  }
>;

export type RepositoryGitDeliveryProfile =
  "repository_git" | "github_installation" | "github_repository";

export function validRepositoryGitRecipient(
  value: RepositoryGitRecipient | undefined,
  profile: RepositoryGitDeliveryProfile | undefined,
  authorization?: ProxyPlan["repositoryGitAuthorization"],
): boolean {
  return (
    !!value &&
    profile !== undefined &&
    (authorization === "network-policy"
      ? /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          value.nativeStartupId ?? "",
        )
      : !Object.hasOwn(value, "nativeStartupId")) &&
    (authorization === undefined ||
      authorization === "online-request" ||
      (authorization === "network-policy" && profile === "github_repository") ||
      (authorization === "request-hook-observed" &&
        profile === "github_installation" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          value.observedHook?.startupId ?? "",
        ) &&
        /^[0-9a-f]{64}$/.test(value.observedHook?.observationId ?? ""))) &&
    value.authorization === authorization &&
    (authorization === "request-hook-observed" || value.observedHook === undefined) &&
    value.deliveryProfile ===
      (profile === "github_installation" || profile === "github_repository"
        ? profile
        : undefined) &&
    repositoryGitRecipientFields.every(
      (key) =>
        (authorization === "online-request" &&
          (key === "processInstanceId" || key === "networkInstanceId") &&
          value.processInstanceId === undefined &&
          value.networkInstanceId === undefined) ||
        (typeof value[key] === "string" && value[key]!.trim().length > 0),
    )
  );
}

/** Recorded only from authenticated adapter observation of the exact installed policy. */
export interface EgressInstallation {
  readonly plan: ProxyPlan;
  readonly sandboxId: string;
  readonly sender: EgressRef;
  readonly installedAt: string;
  /** Adapter-verified installation fence. Historical evidence must be revalidated for each use. */
  readonly enforcement: {
    readonly instanceId: string;
    readonly configurationId: string;
    readonly policyHash: string;
    readonly authorityScope: "execution";
    /** Public key bound by the adapter to this installation, never selected by a request. */
    readonly peerKeyId?: string;
    /** Required for protected repository Git. Never infer this association from a matching policy. */
    readonly repositoryGitRecipient?: RepositoryGitRecipient;
  };
}

export interface EgressRequest {
  readonly id: string;
  readonly method: string;
  readonly url: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
  readonly deadlineAt: string;
  readonly bindingId?: string;
  /** Execution policy observed on the intercepted connection, covered by the signed opening. */
  readonly verifiedExecutionPolicyHash?: string;
}

export interface InferenceOperation {
  readonly kind: "inference";
  readonly action: "generate";
  readonly model: string;
}

export type EgressOperation =
  | InferenceOperation
  | { readonly kind: "prepared_scope"; readonly action: string }
  | {
      readonly kind: "github_repository_metadata" | "credential_free_repository_metadata";
      readonly repository: string;
      readonly repositoryId: string;
    };

export type EgressMaterialEvidence = StaticMaterialEvidence | PreparedTokenEvidence;

export type EgressSelectionEvidence = EgressMaterialEvidence | NoMaterialSelection;

export interface StaticMaterialEvidence {
  readonly kind: "static";
  readonly source: EgressSourceKey;
  readonly binding: EgressRef;
  readonly grantHash: string;
  readonly isolationId: string;
  readonly adoption: "live";
  readonly materialRefId: string;
  readonly secret: SecretReference;
  readonly secretDriver: EgressRef;
  readonly materialId: string;
  readonly materialVersion: string;
  readonly authoritativeObservedAt: string;
  readonly usableUntil: string;
  readonly retention: "none";
}

export type EgressRefusal =
  | {
      readonly kind: "denied";
      readonly code:
        | "identity"
        | "unauthorized"
        | "withdrawn"
        | "stale_configuration"
        | "scope_mismatch"
        | "ambiguous_route"
        | "invalid_handle"
        | "unsupported_operation";
    }
  | {
      readonly kind: "not_ready";
      readonly code: "material_missing" | "attachment_pending" | "expired";
    }
  | { readonly kind: "unavailable"; readonly code: "authority" | "secret_store" | "resolver" }
  | { readonly kind: "cancelled" | "deadline_exceeded" };

export interface EgressResponse {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
  /** Complete, ordered trailers, including an empty list when the upstream sent none. */
  readonly trailers: readonly (readonly [string, string])[];
}

/** Installed trusted provider semantics; callers never supply code or an injection callback. */
export interface CredentialProviderDefinition {
  readonly ref: EgressRef;
  readonly schemaVersion: 1;
  readonly sourceType: CredentialSourceType;
  normalizeConfig(config: Readonly<Record<string, string>>): Readonly<Record<string, string>>;
  normalizeGrant(
    models: readonly string[],
    config?: Readonly<Record<string, string>>,
  ): InferenceGrant | GitHubMetadataGrant | CredentialFreeMetadataGrant | PreparedTokenGrant;
  routes(
    source: Readonly<LegacyCredentialSource>,
    binding: EgressBinding,
    harnessConfiguration?: Readonly<Record<string, unknown>>,
  ): readonly EgressRoute[];
  /**
   * On refusal, optionally report one stable provider-owned rule ID (1–255).
   * IDs must not encode request data. Report synchronously, only for a matched
   * destination; accepted operations and ambiguous diagnostics discard the ID.
   */
  classify(
    route: EgressRoute,
    request: EgressRequest,
    refused?: (rule: number) => void,
  ): EgressOperation | undefined;
  inject(value: string): readonly (readonly [string, string])[];
  /** Positive provider evidence only; status alone never identifies rejected credentials. */
  credentialRejected(response: EgressResponse): boolean;
  protectResponse(
    response: EgressResponse,
    value: string | undefined,
    request: EgressRequest,
    operation: EgressOperation,
  ): EgressResponse | undefined;
}

export interface CredentialSourceControl {
  readonly backend: EgressRef;
  readonly sender: EgressRef;
  readonly resolver: EgressRef;
  readonly providers: readonly CredentialProviderDefinition[];
  /** Capability evidence is obtained from the actual configured counterpart, never inferred. */
  assertAvailable(
    signal: AbortSignal,
    profile?: RepositoryGitDeliveryProfile,
    nativeGit?: "v1",
  ): Promise<
    | void
    | "github_installation"
    | {
        readonly profile: RepositoryGitDeliveryProfile;
        readonly authorization: NonNullable<ProxyPlan["repositoryGitAuthorization"]>;
      }
  >;
}

/** An older Driver may silently ignore a new profile argument. Only an explicit confirmation
 * qualifies it to attempt installation-wide Git (Basic) and GitHub API (Bearer) delivery,
 * and a v4 sender must enforce the original send cutoff. Online authorization requires a
 * distinct positive response; discovery is not proof of the installed enforcement. */
export async function repositoryGitAuthorization(
  control: CredentialSourceControl,
  signal: AbortSignal,
  profile?: RepositoryGitDeliveryProfile,
  nativeGit?: "v1",
): Promise<
  "exact-dispatch" | NonNullable<ProxyPlan["repositoryGitAuthorization"]> | "unavailable"
> {
  if (nativeGit !== undefined) {
    if (nativeGit !== "v1" || profile !== "github_repository") {
      return "unavailable";
    }
    const confirmed = await control.assertAvailable(signal, profile, nativeGit);
    return confirmed &&
      typeof confirmed === "object" &&
      confirmed.profile === profile &&
      confirmed.authorization === "network-policy"
      ? "network-policy"
      : "unavailable";
  }
  const confirmed = await control.assertAvailable(signal, profile);
  if (profile && typeof confirmed === "object" && confirmed !== null) {
    if (
      profile === "github_installation" &&
      confirmed.profile === profile &&
      confirmed.authorization === "request-hook-observed"
    ) {
      return "request-hook-observed";
    }
    return confirmed.profile === profile && confirmed.authorization === "online-request"
      ? "online-request"
      : "unavailable";
  }
  return (confirmed === undefined &&
    profile !== "github_installation" &&
    profile !== "github_repository") ||
    (profile === "github_installation" && confirmed === profile)
    ? "exact-dispatch"
    : "unavailable";
}

/** Compatibility query for a sender that implements the v4 exact-dispatch contract. */
export async function repositoryGitProfileAvailable(
  control: CredentialSourceControl,
  signal: AbortSignal,
  profile?: RepositoryGitDeliveryProfile,
): Promise<boolean> {
  return (await repositoryGitAuthorization(control, signal, profile)) === "exact-dispatch";
}

export interface ProxyWiring {
  readonly plan: ProxyPlan;
  /** Nonsecret adapter-owned configuration; only the paired Sandbox interprets it. */
  readonly configuration: Readonly<Record<string, unknown>>;
}

export interface ProxyRevisionContext {
  readonly namespace: Readonly<Namespace>;
  readonly revision: Readonly<AgentRevision>;
  readonly plan: ProxyPlan;
  readonly signal: AbortSignal;
}

/** Versioned, compare-and-reduce operation. The paired Sandbox must retain deny-all
 * when routes is empty. No creation, replacement, expansion or business request replay. */
export interface CredentialPolicyReduction {
  readonly version: 1 | 2;
  readonly operationId: string;
  readonly expected: EgressInstallation;
  readonly retained: ProxyPlan;
}

/** Positive observation from the enforcing peer, independently queried after apply. */
export interface CredentialPolicyObservation {
  readonly operationId: string;
  readonly installation: EgressInstallation;
}

/** Capability of the paired Credential Proxy and Sandbox. Every installation path must
 * honor persistent reduction tombstones: stale configure/enroll cannot restore a route.
 * Observation identifies the currently enforced policy, not just an accepted request.
 * An already authorized send may finish; this does not replace per-request OCC checks. */
export type CredentialPolicyReducer = CredentialPolicyReducerOperations &
  (
    | { readonly version: 1 }
    | {
        /** v2 also removes repositoryGit, preserving the exact recipient and other bindings. */
        readonly version: 2;
        /** Authenticate the configured enforcing counterpart's reduction capability. */
        assertAvailable(signal: AbortSignal): Promise<void>;
      }
  );

interface CredentialPolicyReducerOperations {
  /** Compare exact Driver registration, execution, recipient and policy generation before
   * applying. Persist operation identity and reject stale or conflicting reductions. */
  apply(context: ProxyRevisionContext, reduction: CredentialPolicyReduction): Promise<void>;
  /** Inspect the original operation and current enforced policy; never apply or repair. */
  observe(
    context: ProxyRevisionContext,
    reduction: CredentialPolicyReduction,
  ): Promise<CredentialPolicyObservation | undefined>;
}

export interface CredentialPolicyWithdrawalOptions {
  readonly recheck?: boolean;
  readonly reducePolicy?: (
    context: ProxyRevisionContext,
  ) => Promise<"withdrawn" | "pending" | "retire-runtime">;
}

/** Material-free change event; a missing version does not prevent delivery. */
export interface CredentialUpdateNotification {
  readonly sourceRef: CredentialSourceReference;
  readonly version?: string;
}

// TODO(credential proxy cutover): remove this contract after legacy protected serving is retired.
export interface LegacyEgressProxyDriver extends Driver {
  readonly capability: "credential_proxy";
  readonly sourceControl: CredentialSourceControl;
  readonly policyReduction?: CredentialPolicyReducer;
  /** API process: bind the installed transport's exchange owner once, before accepting requests. */
  bindExchange?(
    createCredentialProxy: (owner: EgressExchangeOwner) => CredentialProxyExchange,
  ): Promise<CredentialProxyBinding>;
  /** Worker process: bind this sender to the installation's checked Git delivery authority. */
  bindRepositoryGit?(authority: ProtectedRepositoryGitAuthority): Promise<RepositoryGitBinding>;
  configureRevision(context: ProxyRevisionContext): Promise<ProxyWiring>;
  wiringStatus(
    context: ProxyRevisionContext,
    prepared: ProxyWiring,
  ): Promise<EgressInstallation | undefined>;
  /** Query the counterpart again; persisted installation records are not readiness leases. */
  verifyInstallation(
    context: ProxyRevisionContext,
    installation: EgressInstallation,
  ): Promise<boolean>;
  removeRevision(context: ProxyRevisionContext): Promise<boolean>;
}

/** Trusted, material-free context for a staged credential deployment. */
export interface CredentialDeploymentContext {
  readonly namespace: Readonly<Namespace>;
  readonly revision: Readonly<AgentRevision>;
  readonly signal: AbortSignal;
}

/** Credential delivery for staged Agent deployments, independent of legacy protected egress. */
export interface CredentialProxyDriver extends Driver {
  readonly capability: "credential_proxy_delivery";
  /** Prepare staged proxy resources for this exact Namespace and Agent revision. */
  deployProxy(
    context: CredentialDeploymentContext,
    input: {
      readonly deployment: CredentialDeploymentRef;
      readonly networkAccessPolicy: NetworkAccessPolicy;
      readonly injectionPolicies: readonly CredentialInjectionPolicy[];
    },
  ): Promise<{ readonly proxyRouting?: CredentialProxyRouting }>;
  /** Configure this revision's actual target; reject a mismatched target before resolving. */
  configureDeployment(
    context: CredentialDeploymentContext,
    input: CredentialDeploymentConfiguration & {
      readonly bindings: readonly {
        readonly binding: DeploymentCredentialBinding;
        /** Authorized only for binding.sourceRef; resolve once for a necessary deployment push or refresh. */
        readonly resolveCredential: () => Promise<ResolvedCredential>;
        /** Nonsecret provider locator for an implementation that owns both services. */
        readonly sharedProviderRef?: Readonly<Record<string, string>>;
      }[];
      readonly injectionPolicies: readonly CredentialInjectionPolicy[];
    },
  ): Promise<{ readonly credentialProjections: readonly CredentialProjection[] }>;
  /** Observe without reload, repair or upstream user operations. Each binding using pushed material
   * needs a serving copy on this target, and every serving copy must have the expected version.
   * A shared provider instead needs the current effective policy. Both require the expected configuration. */
  getDeploymentStatus(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ): Promise<CredentialDeploymentReadiness>;
  /** Remove only resources bound to this target, or unbound resources if staging failed. */
  removeDeployment(
    context: CredentialDeploymentContext,
    input:
      | { readonly targetRef: CredentialDeploymentTarget; readonly bindingRefs?: readonly string[] }
      | { readonly unboundDeployment: CredentialDeploymentRef },
  ): Promise<void>;
  /** Handle an update for this exact source, without an Agent revision. With no delivery resource,
   * succeed without resolving or creating one. Otherwise resolve only when transfer is needed.
   * A push requires a version on resolved material and acknowledges only after every serving copy
   * can use it. Concurrent updates must not restore an older delivered version. */
  notifyCredentialUpdated?(
    notification: CredentialUpdateNotification,
    resolveCredential: () => Promise<ResolvedCredential>,
    signal: AbortSignal,
  ): Promise<void>;
}

const strictDeploymentShape = { additionalProperties: false } as const;
const nonemptyDeploymentString = Type.String({ pattern: "\\S" });
const deploymentSourceRef = Type.Object(
  {
    kind: Type.Literal("credential_source"),
    namespaceId: nonemptyDeploymentString,
    id: nonemptyDeploymentString,
  },
  strictDeploymentShape,
);
const deploymentConsumer = Type.Union([
  Type.Object(
    {
      kind: Type.Literal("plugin"),
      pluginId: nonemptyDeploymentString,
      requirement: nonemptyDeploymentString,
      connection: nonemptyDeploymentString,
    },
    strictDeploymentShape,
  ),
  Type.Object(
    { kind: Type.Literal("credential_source"), sourceId: nonemptyDeploymentString },
    strictDeploymentShape,
  ),
  Type.Object(
    { kind: Type.Literal("model"), providerId: nonemptyDeploymentString },
    strictDeploymentShape,
  ),
  Type.Object({ kind: Type.Literal("repository") }, strictDeploymentShape),
]);
const credentialDeploymentShape = Type.Object(
  {
    driver: Type.Object(
      {
        id: nonemptyDeploymentString,
        implementation: nonemptyDeploymentString,
        configurationId: Type.String({ pattern: "^[0-9a-f]{64}$" }),
      },
      strictDeploymentShape,
    ),
    proxyDriverId: nonemptyDeploymentString,
    networkAccessPolicy: Type.Object(
      { allowed: Type.Array(Type.Unknown()) },
      strictDeploymentShape,
    ),
    bindings: Type.Array(
      Type.Object(
        {
          bindingRef: nonemptyDeploymentString,
          sourceRef: deploymentSourceRef,
          consumer: deploymentConsumer,
          projection: Type.Object(
            {
              environment: Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
              presentation: Type.Union([
                Type.Literal("bearer"),
                Type.Literal("x-api-key"),
                Type.Literal("repository_git"),
                Type.Literal("github_installation"),
                Type.Literal("github_repository"),
              ]),
            },
            strictDeploymentShape,
          ),
        },
        strictDeploymentShape,
      ),
    ),
    injectionPolicies: Type.Array(
      Type.Object(
        {
          bindingRef: nonemptyDeploymentString,
          allowedRequests: Type.Array(Type.Unknown(), { minItems: 1 }),
        },
        strictDeploymentShape,
      ),
    ),
  },
  strictDeploymentShape,
);

/** Recognize persisted shape and internal references without claiming live source authority. */
function validCredentialDeployment(
  deployment: NonNullable<AgentRevision["credentialDeployment"]>,
): boolean {
  if (
    !Check(credentialDeploymentShape, deployment) ||
    validateMatches(deployment.networkAccessPolicy.allowed, "").length
  ) {
    return false;
  }
  const bindings = new Set<string>();
  const environments = new Set<string>();
  const credentialSourceConsumers = new Set<string>();
  for (const binding of deployment.bindings) {
    const presentation = binding.projection.presentation;
    if (
      bindings.has(binding.bindingRef) ||
      environments.has(binding.projection.environment) ||
      (binding.consumer.kind === "plugin" && presentation !== "bearer") ||
      (binding.consumer.kind === "credential_source" &&
        (presentation !== "bearer" ||
          binding.consumer.sourceId !== binding.sourceRef.id ||
          credentialSourceConsumers.has(binding.consumer.sourceId))) ||
      (binding.consumer.kind === "model" &&
        presentation !== "bearer" &&
        presentation !== "x-api-key") ||
      (binding.consumer.kind === "repository" &&
        presentation !== "repository_git" &&
        presentation !== "github_installation" &&
        presentation !== "github_repository")
    ) {
      return false;
    }
    bindings.add(binding.bindingRef);
    environments.add(binding.projection.environment);
    if (binding.consumer.kind === "credential_source") {
      credentialSourceConsumers.add(binding.consumer.sourceId);
    }
  }
  for (const injection of deployment.injectionPolicies) {
    if (
      !bindings.delete(injection.bindingRef) ||
      validateMatches(injection.allowedRequests, "").length ||
      !injection.allowedRequests.every((rule) =>
        requestCovered(rule, deployment.networkAccessPolicy.allowed),
      )
    ) {
      return false;
    }
  }
  return bindings.size === 0;
}

/** Durable admission semantics. v8 is standalone custody and v9 is native Git. */
export type ExecutionAdmission =
  | { readonly version: 2; readonly mode: "unprotected" }
  | { readonly version: 3 | 4 | 5 | 6 | 7; readonly mode: "protected" }
  | { readonly version: 8; readonly mode: "standalone" }
  | { readonly version: 9; readonly mode: "protected" };

export function protectedRepositoryGitAdmission(
  admission: ExecutionAdmission | undefined,
): boolean {
  return (
    admission?.mode === "protected" &&
    (admission.version === 4 ||
      admission.version === 5 ||
      admission.version === 6 ||
      admission.version === 7 ||
      admission.version === 9)
  );
}

type ExecutionAdmissionRevision = Pick<
  AgentRevision,
  "executionAdmission" | "egressPlan" | "credentialDeployment"
> &
  Partial<Pick<AgentRevision, "harnessAuth" | "credentialSources">>;

/** Recognition only. A valid protected schema is not proof of deployability. */
export function assertExecutionAdmission(revision: ExecutionAdmissionRevision): void {
  const admission = revision.executionAdmission;
  if (
    !admission ||
    (!(admission.version === 2 && admission.mode === "unprotected") &&
      !(admission.version === 8 && admission.mode === "standalone") &&
      !(
        (admission.version === 3 || protectedRepositoryGitAdmission(admission)) &&
        admission.mode === "protected"
      )) ||
    (admission.mode !== "protected" &&
      admission.mode !== "unprotected" &&
      admission.mode !== "standalone") ||
    Object.keys(admission).some((key) => key !== "version" && key !== "mode")
  ) {
    throw new Error("Missing or unsupported durable execution admission.");
  }
  if (admission.mode === "standalone") {
    if (
      revision.egressPlan !== undefined ||
      revision.credentialDeployment === undefined ||
      !validCredentialDeployment(revision.credentialDeployment)
    ) {
      throw new Error("Invalid staged credential deployment admission.");
    }
    const auth = revision.harnessAuth;
    if (
      auth?.method === "credential_source" &&
      auth.tokenServiceInstanceId !== undefined &&
      (Object.hasOwn(auth, "credentialGatewayId") || Object.hasOwn(auth, "loginMode"))
    ) {
      throw new Error("Invalid staged credential source snapshot.");
    }
    return;
  }
  if (
    revision.credentialDeployment !== undefined ||
    (revision.harnessAuth?.method === "credential_source" &&
      revision.harnessAuth.tokenServiceInstanceId !== undefined) ||
    revision.credentialSources?.some((source) => source.tokenServiceInstanceId !== undefined)
  ) {
    throw new Error("Staged credential deployment requires its own execution admission.");
  }
  if ((admission.mode === "protected") !== (revision.egressPlan !== undefined)) {
    throw new Error("Inconsistent durable execution admission and egress plan.");
  }
  if (admission.mode === "protected" && !Array.isArray(revision.egressPlan?.routes)) {
    throw new Error("Invalid protected execution plan.");
  }
  const plan = revision.egressPlan;
  if (
    (plan?.policyReductionVersion !== undefined &&
      !(
        (plan.policyReductionVersion === 1 && admission.version === 3) ||
        (plan.policyReductionVersion === 2 && admission.version === 7)
      )) ||
    (plan &&
      new Set(plan.routes.map((route) => route.binding.source.source.id)).size > 1 &&
      plan.policyReductionVersion === undefined)
  ) {
    throw new Error("Protected execution requires its admitted policy reduction capability.");
  }
  if (admission.version === 7 && plan?.policyReductionVersion !== 2) {
    throw new Error("Reducible repository Git requires reduction version 2.");
  }
  const repository = revision.egressPlan?.repositoryGit;
  const profile = repositoryGitDeliveryProfile(repository);
  const authorization = {
    2: undefined,
    3: undefined,
    4: undefined,
    5: "online-request",
    6: "request-hook-observed",
    7: undefined,
    9: "network-policy",
  } as const;
  if (
    (protectedRepositoryGitAdmission(admission)
      ? profile === undefined
      : repository !== undefined) ||
    authorization[admission.version] !== plan?.repositoryGitAuthorization ||
    (admission.version === 6 && profile !== "github_installation") ||
    (admission.version === 9 &&
      (profile !== "github_repository" ||
        repository?.standingApprovalId !== undefined ||
        !Number.isSafeInteger(repository?.deadlineWallMs) ||
        repository!.deadlineWallMs <= 0))
  ) {
    throw new Error("Repository Credential Proxy requires its own protected execution admission.");
  }
  const source = revision.egressPlan?.harnessCredentialSource;
  if (
    source !== undefined &&
    (!protectedRepositoryGitAdmission(admission) ||
      source.method !== "credential_source" ||
      !source.sourceId ||
      !source.credentialGatewayId ||
      !source.sourceType ||
      (admission.version !== 7 && revision.egressPlan!.routes.length !== 0))
  ) {
    throw new Error(
      "Invalid independent Harness credential source in repository execution admission.",
    );
  }
  const owner = revision.egressPlan?.driver;
  if (
    admission.version === 3 || protectedRepositoryGitAdmission(admission)
      ? !owner ||
        typeof owner.id !== "string" ||
        !owner.id.trim() ||
        typeof owner.implementation !== "string" ||
        !owner.implementation.trim() ||
        !/^[0-9a-f]{64}$/u.test(owner.configurationId) ||
        Object.keys(owner).length !== 3
      : owner !== undefined
  ) {
    throw new Error("Invalid protected Driver registration in execution admission.");
  }
}

/** Default cutoff for Compute implementations without protected installation and release. */
export function assertExecutionReleaseAllowed(revision: ExecutionAdmissionRevision): void {
  assertExecutionAdmission(revision);
  if (revision.executionAdmission.mode !== "unprotected") {
    throw new Error(
      "Protected execution is unavailable on a Compute without exact installation and release.",
    );
  }
}
