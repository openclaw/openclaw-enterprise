import { Type } from "typebox";
import { Check } from "typebox/value";
import { startupModelSourceAuth } from "../../harness-auth.ts";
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
  CredentialProjection,
  CredentialProxyRouting,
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
  ): Promise<{ readonly proxyRouting?: CredentialProxyRouting }>;
  /** Configure this revision's actual target; reject a mismatched target before resolving. */
  configureDeployment(
    context: CredentialDeploymentContext,
    input: CredentialDeploymentConfiguration & {
      readonly bindings: readonly {
        readonly bindingRef: string;
        /** Authorized only for binding.sourceRef; resolve once for a necessary deployment push or refresh. */
        readonly resolveCredential: () => Promise<ResolvedCredential>;
      }[];
    },
  ): Promise<{ readonly credentialProjections: readonly Omit<CredentialProjection, "account">[] }>;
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
  /** Retire detached delivery copies. Only TokenService deletes the authoritative Source. */
  retireSource(
    namespace: Readonly<Namespace>,
    source: CredentialSourceReference,
    signal: AbortSignal,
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
  Type.Object({ kind: Type.Literal("credential_source") }, strictDeploymentShape),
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
          injectionPolicy: Type.Object(
            {
              allowedRequests: Type.Array(Type.Unknown(), { minItems: 1 }),
            },
            strictDeploymentShape,
          ),
          projection: Type.Object(
            {
              environment: Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }),
            },
            strictDeploymentShape,
          ),
        },
        strictDeploymentShape,
      ),
      { minItems: 1 },
    ),
  },
  strictDeploymentShape,
);

/** Check the rules saved at admission, not current grants or withdrawal state. */
function validCredentialDeployment(
  deployment: NonNullable<AgentRevision["credentialDeployment"]>,
  modelId: string | undefined,
  sources: ReadonlyMap<string, string>,
  needsRepository: boolean,
): boolean {
  if (
    !Check(credentialDeploymentShape, deployment) ||
    validateMatches(deployment.networkAccessPolicy.allowed, "").length
  ) {
    return false;
  }
  const bindings = new Set<string>();
  const environments = new Set<string>();
  const direct = new Set<string>();
  const used = new Set<string>();
  let model = false;
  let repository = false;
  for (const binding of deployment.bindings) {
    const { sourceRef, consumer, injectionPolicy } = binding;
    const sourceType = sources.get(sourceRef.id);
    if (
      (consumer.kind === "repository"
        ? sourceType !== "github-app-installation"
        : sourceType !== "static" && sourceType !== "oauth2-refresh-token") ||
      bindings.has(binding.bindingRef) ||
      environments.has(binding.projection.environment) ||
      validateInjectionRules(injectionPolicy.allowedRequests, "").length ||
      !injectionPolicy.allowedRequests.every((rule) =>
        requestCovered(rule, deployment.networkAccessPolicy.allowed),
      )
    ) {
      return false;
    }
    bindings.add(binding.bindingRef);
    environments.add(binding.projection.environment);
    used.add(sourceRef.id);
    if (consumer.kind === "model") {
      if (model || sourceRef.id !== modelId) {
        return false;
      }
      model = true;
    } else if (consumer.kind === "credential_source") {
      if (sourceRef.id === modelId || direct.has(sourceRef.id)) {
        return false;
      }
      direct.add(sourceRef.id);
    } else if (consumer.kind === "repository") {
      if (repository) {
        return false;
      }
      repository = true;
    }
  }
  return (
    model === (modelId !== undefined) &&
    repository === needsRepository &&
    used.size === sources.size
  );
}

export type ExecutionAdmissionRevision = Pick<
  AgentRevision,
  "harness" | "harnessAuth" | "credentialSources" | "credentialDeployment" | "repositoryCredentials"
>;

/** A missing deployment must not turn a staged credential into a startup secret. */
export function assertExecutionAdmission(revision: ExecutionAdmissionRevision): void {
  const { harness, harnessAuth: auth, credentialDeployment, repositoryCredentials } = revision;
  const sources = new Map<string, string>();
  for (const source of revision.credentialSources ?? []) {
    if (
      !source.sourceId ||
      !source.tokenServiceInstanceId ||
      !source.sourceType ||
      sources.has(source.sourceId)
    ) {
      throw new Error("Invalid credential Source snapshot.");
    }
    sources.set(source.sourceId, source.sourceType);
  }
  const modelId = auth?.method === "credential_source" ? auth.sourceId : undefined;
  const startup = startupModelSourceAuth(harness, auth);
  if (credentialDeployment !== undefined) {
    if (
      startup ||
      (auth.method === "credential_source" && auth.startup !== undefined) ||
      !validCredentialDeployment(
        credentialDeployment,
        modelId,
        sources,
        repositoryCredentials?.authorization === "credential_source",
      )
    ) {
      throw new Error("Invalid staged credential deployment admission.");
    }
    return;
  }
  if (
    repositoryCredentials?.authorization === "credential_source" ||
    (modelId !== undefined &&
      (!startup ||
        sources.get(modelId) !== "static" ||
        revision.credentialSources?.[0]?.connectionTemplate !== undefined)) ||
    sources.size !== (startup ? 1 : 0)
  ) {
    throw new Error("The selected credentials require staged credential delivery.");
  }
}

/** Compute implementations without staged credential delivery admit only direct execution. */
export function assertExecutionReleaseAllowed(revision: ExecutionAdmissionRevision): void {
  assertExecutionAdmission(revision);
  if (revision.credentialDeployment !== undefined) {
    throw new Error("The selected Compute does not support staged credential delivery.");
  }
}
