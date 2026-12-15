import { Type } from "typebox";
import { Check } from "typebox/value";
import { startupModelSourceAuth } from "../../harness-auth.ts";
import { validateSandboxNetworkGrants, validSandboxPolicySelectors } from "../../sandbox-policy.ts";
import { validatePublicOnlyAdditions } from "../../sandbox-network-authority.ts";
import { validateSandboxDeploymentNetworkGrants } from "../../sandbox-deployment-network.ts";
import {
  requestCovered,
  validateInjectionRules,
  validateMatches,
} from "../../deployment-request-match.ts";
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
import type { ResolvedCredential } from "../token-service/index.ts";

export { repositoryGitDeliveryProfile } from "../repo/index.ts";
import type { PreparedTokenEvidence } from "../../prepared-token.ts";
import type { Driver } from "../index.ts";
import type {
  AgentRevision,
  CredentialSourceReference,
  Namespace,
  HistoricalSecretReference,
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

/** Cancellation and the absolute bound for one credential read. */
export interface CredentialReadLifetime {
  readonly signal: AbortSignal;
  readonly deadlineAt: string;
}

export interface EgressExecution {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly servicePrincipalId: string;
  readonly revisionId: string;
  readonly executionId: string;
}

/** Durable selection, not evidence that material was missing or that a send occurred. */
export interface NoMaterialSelection {
  readonly kind: "no_material_required";
  readonly source: EgressSourceKey;
  readonly binding: EgressRef;
  readonly grantHash: string;
  readonly isolationId: string;
}

export type RepositoryGitDeliveryProfile =
  "repository_git" | "github_installation" | "github_repository";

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
  readonly secret: HistoricalSecretReference;
  readonly secretDriver: EgressRef;
  readonly materialId: string;
  readonly materialVersion: string;
  readonly authoritativeObservedAt: string;
  readonly usableUntil: string;
  readonly retention: "none";
}

/** Exact Agent revision targeted by a scoped credential delivery retry. */
export interface CredentialUpdateRecipient {
  readonly agentId: string;
  readonly revisionId: string;
}

/**
 * Material-free change event; a missing version does not prevent delivery.
 *
 * When `recipient` is omitted (the Source-wide default for `TokenService` renewal or
 * rotation), the Proxy updates every serving copy of `sourceRef`.
 *
 * When `recipient` is present (operator-triggered Agent retry via
 * `POST /namespaces/:namespaceId/agents/:agentId/credentials/push`):
 * - Per-revision copy proxies (such as Strands Box, where each revision Pod owns an
 *   isolated `-refresh` Secret) narrow delivery and recipient authorization to copies
 *   matching `{ agentId, revisionId }`.
 * - Shared-Provider proxies under OCC custody (`OpenShellCredentialProxyDriver` with
 *   `nativeSourceOwner === false`) still authorize every Sandbox with active
 *   configuration attached to the shared Provider before mutating it.
 * - Native OpenShell custody (`nativeSourceOwner === true`) reads the authoritative
 *   native Provider (and checks `resourceVersion` when `version` is given) without
 *   mutating Provider copies or running OCC's recipient loop.
 */
export interface CredentialUpdateNotification {
  readonly sourceRef: CredentialSourceReference;
  readonly version?: string;
  /**
   * Optional target Agent revision for a scoped delivery retry.
   * Per-revision copy proxies limit delivery and authorization to this exact revision;
   * OCC-custody shared-Provider proxies continue authorizing every attached Sandbox;
   * native OpenShell custody verifies the authoritative native Provider read-only.
   */
  readonly recipient?: CredentialUpdateRecipient;
}

/** Trusted, material-free context for a staged credential deployment. */
export interface CredentialDeploymentContext {
  /** Start one prepared credential write under current Worker authority. The callback
   * must start the effect synchronously. Its result settles outside the transaction. */
  readonly dispatchStagedWrite?: (<T>(send: () => Promise<T>) => Promise<T>) | undefined;
  readonly namespace: Readonly<Namespace>;
  readonly revision: Readonly<AgentRevision>;
  readonly signal: AbortSignal;
}

/** Credential delivery for staged Agent deployments. */
export interface CredentialProxyDriver extends Driver {
  readonly capability: "credential_proxy";
  /**
   * True when this Proxy cannot detach individual staged bindings from a running execution.
   * Pending withdrawals wait until runtime retirement, active maintenance behind a pending
   * non-model withdrawal observes retained status when Compute supports it, and terminal
   * credential failure or withdrawal-blocked first activation retires the published execution.
   */
  readonly requiresRuntimeRetirementForWithdrawal?: true;
  /**
   * True when static credentials are projected immutably at runtime startup and cannot
   * be updated in place on a running execution. Operator-wide delivery retries
   * (`sources: "all"`) skip static Sources on this Proxy, and TokenService skips
   * post-commit static push notifications after verifying all executions are retired.
   */
  readonly requiresRuntimeRetirementForStaticUpdate?: true;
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
  /** Handle an update for this exact source. When `notification.recipient` is omitted, update
   * every serving copy for the source; when present, per-revision copy proxies narrow delivery
   * and recipient authorization to that exact Agent revision, OCC-custody shared-Provider
   * proxies still authorize every Sandbox with active configuration attached to the shared
   * Provider, and native OpenShell custody checks the authoritative native Provider read-only.
   * With no matching delivery resource, succeed without resolving or creating one. Otherwise
   * resolve only when transfer is needed. A push requires a version on resolved material and
   * acknowledges only after every affected serving copy can use it. Concurrent updates must not
   * restore an older delivered version. */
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
    if (
      bindings.has(binding.bindingRef) ||
      environments.has(binding.projection.environment) ||
      (binding.consumer.kind === "credential_source" &&
        (binding.consumer.sourceId !== binding.sourceRef.id ||
          credentialSourceConsumers.has(binding.consumer.sourceId)))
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
      validateInjectionRules(injection.allowedRequests, "").length ||
      !injection.allowedRequests.every((rule) =>
        requestCovered(rule, deployment.networkAccessPolicy.allowed),
      )
    ) {
      return false;
    }
  }
  return bindings.size === 0;
}

export type ExecutionAdmission =
  | { readonly version: 2; readonly mode: "unprotected" }
  | { readonly version: 8; readonly mode: "standalone" };

type ExecutionAdmissionRevision = Pick<
  AgentRevision,
  "executionAdmission" | "credentialDeployment"
> &
  Partial<Pick<AgentRevision, "harness" | "harnessAuth" | "credentialSources" | "sandboxPolicy">>;

/** Check current admission before writing a revision or handing it to Compute. */
export function assertExecutionAdmission(revision: ExecutionAdmissionRevision): void {
  const admission = revision.executionAdmission;
  if (
    !admission ||
    (!(admission.version === 2 && admission.mode === "unprotected") &&
      !(admission.version === 8 && admission.mode === "standalone")) ||
    Object.hasOwn(revision, "egressPlan") ||
    Object.keys(admission).some((key) => key !== "version" && key !== "mode")
  ) {
    throw new Error("Missing or unsupported durable execution admission.");
  }
  // A revision is executable input. Never expand missing selectors while reading it.
  if (revision.sandboxPolicy !== undefined) {
    const snapshot = revision.sandboxPolicy;
    validateSandboxNetworkGrants(snapshot?.additions);
    validatePublicOnlyAdditions(snapshot);
    if (snapshot.deploymentGrants !== undefined) {
      validateSandboxDeploymentNetworkGrants(snapshot.deploymentGrants);
    }
    if (!validSandboxPolicySelectors(snapshot)) {
      throw new Error("Missing or unsupported Sandbox policy defaults or selectors.");
    }
  }
  if (admission.mode === "standalone") {
    if (
      revision.credentialDeployment === undefined ||
      !validCredentialDeployment(revision.credentialDeployment)
    ) {
      throw new Error("Invalid staged credential deployment admission.");
    }
    const auth = revision.harnessAuth;
    if (
      auth?.method === "credential_source" &&
      auth.tokenServiceInstanceId !== undefined &&
      (Object.hasOwn(auth, "credentialGatewayId") ||
        Object.hasOwn(auth, "loginMode") ||
        Object.hasOwn(auth, "startup"))
    ) {
      throw new Error("Invalid staged credential source snapshot.");
    }
    return;
  }
  const auth = revision.harnessAuth;
  const startupModel = startupModelSourceAuth(revision.harness, auth);
  const directModel =
    startupModel?.sourceType === "static" &&
    !Object.hasOwn(startupModel, "credentialGatewayId") &&
    !Object.hasOwn(startupModel, "loginMode")
      ? startupModel
      : undefined;
  if (
    revision.credentialDeployment !== undefined ||
    (auth?.method === "credential_source" &&
      auth.tokenServiceInstanceId !== undefined &&
      directModel === undefined) ||
    revision.credentialSources?.some(
      (source) =>
        source.tokenServiceInstanceId !== undefined &&
        (directModel === undefined ||
          source.sourceId !== directModel.sourceId ||
          source.sourceType !== "static" ||
          source.tokenServiceInstanceId !== directModel.tokenServiceInstanceId ||
          Object.hasOwn(source, "credentialGatewayId") ||
          Object.hasOwn(source, "credentialProxyId") ||
          Object.hasOwn(source, "connectionTemplate")),
    )
  ) {
    throw new Error("Staged credential deployment requires its own execution admission.");
  }
}

/** Compute implementations without staged credential delivery admit only direct execution. */
export function assertExecutionReleaseAllowed(revision: ExecutionAdmissionRevision): void {
  assertExecutionAdmission(revision);
  if (revision.executionAdmission.mode !== "unprotected") {
    throw new Error("Standalone execution requires a Compute with staged credential delivery.");
  }
}
