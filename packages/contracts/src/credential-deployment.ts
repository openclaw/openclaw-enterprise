import type {
  AgentRevision,
  BuiltinCodexOAuthAccount,
  CredentialSourceReference,
} from "./index.ts";
import {
  admitRepositoryNetworkPolicy,
  isCanonicalRepositoryGrantList,
} from "./repository-network-policy.ts";
import { credentialHeader } from "./deployment-request-match.ts";
import type { SandboxNetworkGrant } from "./sandbox-policy.ts";

export type DeploymentRequestPolicy =
  | {
      readonly type: "http";
      readonly method: string;
      /** Match exactly unless the path ends in /**, which includes the base path and descendants. */
      readonly path: string;
    }
  | {
      readonly type: "mcp";
      /** Exact MCP endpoint path. */
      readonly path: string;
      readonly method: string;
      readonly toolName?: string;
    };

/** An Agent grant permits every process in the bound Sandbox execution. */
export type DeploymentRequestMatch = Pick<SandboxNetworkGrant, "host" | "ports"> & {
  readonly requestPolicy?: DeploymentRequestPolicy;
} & (
    | { readonly binary: string; readonly subject?: never }
    | { readonly subject: "agent"; readonly binary?: never }
  );

export interface NetworkAccessPolicy {
  readonly allowed: readonly DeploymentRequestMatch[];
}

/** The client formats the value. The proxy restricts substitution to this HTTP header. */
export interface CredentialPresentation {
  readonly header: string;
}

export type CredentialInjectionRule = DeploymentRequestMatch & {
  readonly presentation: CredentialPresentation;
};

export interface CredentialInjectionPolicy {
  readonly bindingRef: string;
  /** Only requests admitted for this binding can receive its credential. */
  readonly allowedRequests: readonly CredentialInjectionRule[];
}

/** Public creation-time inputs. Sandbox enforces the route and denies direct access. */
export interface CredentialProxyRouting {
  readonly endpoint: { readonly host: string; readonly port: number };
  readonly destinations: readonly Pick<DeploymentRequestMatch, "host" | "ports">[];
  readonly publicTrustBundlePem?: string;
}

export interface CredentialDeploymentRef {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly revisionId: string;
}

/** A new sandbox for the same revision has a different incarnation. */
export interface CredentialDeploymentTarget extends CredentialDeploymentRef {
  readonly sandboxId: string;
}

/** Both Drivers observe this desired configuration on this exact target after all writes. */
export interface CredentialDeploymentConfiguration {
  readonly targetRef: CredentialDeploymentTarget;
  readonly configurationId: string;
}

export type CredentialDeploymentReadiness =
  { readonly state: "ready" | "pending" } | { readonly state: "failed"; readonly code: string };

type PluginCredentialConsumer = {
  readonly kind: "plugin";
  readonly pluginId: string;
  readonly requirement: string;
  readonly connection: string;
};

type DirectCredentialConsumer = { readonly kind: "credential_source"; readonly sourceId: string };
type ModelCredentialConsumer = { readonly kind: "model"; readonly providerId: string };
type RepositoryCredentialConsumer = { readonly kind: "repository" };

type DeploymentCredentialConsumer =
  | PluginCredentialConsumer
  | DirectCredentialConsumer
  | ModelCredentialConsumer
  | RepositoryCredentialConsumer;

/** The proxy selects and records delivery for each binding inside its own implementation. */
export interface DeploymentCredentialBinding {
  readonly sourceRef: CredentialSourceReference;
  readonly bindingRef: string;
  readonly projection: { readonly environment: string };
  readonly consumer: DeploymentCredentialConsumer;
}

/** Every request for this binding must use the one header the runtime can enforce. */
export function bindingUsesHeader(
  deployment: { readonly injectionPolicies: readonly CredentialInjectionPolicy[] } | undefined,
  bindingRef: string,
  header: string,
): boolean {
  const matching = deployment?.injectionPolicies.filter(
    (policy) => policy.bindingRef === bindingRef,
  );
  const rules = matching?.[0]?.allowedRequests;
  const expected = header.toLowerCase();
  return (
    matching?.length === 1 &&
    !!rules?.length &&
    rules.every((rule) => credentialHeader(rule?.presentation) === expected)
  );
}

/** Nonsecret issuance information. The Sandbox/runtime installs the placeholder on a fresh launch. */
export interface CredentialProjection {
  readonly bindingRef: string;
  readonly environment: string;
  readonly placeholder:
    { readonly kind: "runtime" } | { readonly kind: "proxy"; readonly value: string };
  /** Nonsecret names and immutable IDs from the authorized repository Source, for client lookup only. */
  readonly githubRepositoryIds?: Readonly<Record<string, string>>;
  /** Trusted, nonsecret account context added by Worker from the authorized model Source. */
  readonly account?: BuiltinCodexOAuthAccount;
}

export interface DeploymentWorkloadRequirement {
  readonly role: "gateway" | "harness";
  readonly image?: string;
  readonly mounts: readonly { readonly path: string; readonly readOnly: boolean }[];
  readonly allowedExecutables?: readonly string[];
  readonly readOnlyRootFilesystem?: boolean;
}

/** The frozen native recipient is distinct from a legacy repository session. */
export function isNativeStagedRepositoryRevision(
  revision: Readonly<
    Pick<
      AgentRevision,
      | "namespaceId"
      | "executionAdmission"
      | "harness"
      | "egressPlan"
      | "harnessAuth"
      | "credentialSources"
      | "credentialDeployment"
      | "sandboxDriverId"
      | "sandboxPolicy"
      | "repositoryCredentials"
    >
  >,
): boolean {
  const deployment = revision.credentialDeployment;
  const repository = revision.repositoryCredentials;
  const policy = revision.sandboxPolicy?.repositoryNetworkPolicy;
  if (
    revision.executionAdmission.version !== 8 ||
    revision.executionAdmission.mode !== "standalone" ||
    revision.egressPlan !== undefined ||
    (revision.harness.id !== "codex" && revision.harness.id !== "openclaw") ||
    revision.harness.mode !== "dedicated" ||
    !deployment ||
    !revision.sandboxDriverId ||
    revision.sandboxPolicy?.driverId !== revision.sandboxDriverId ||
    repository?.authorization !== "credential_source" ||
    Object.keys(repository).length !== 3 ||
    !Object.hasOwn(repository, "authorization") ||
    !Object.hasOwn(repository, "driver") ||
    !Object.hasOwn(repository, "bindings") ||
    !Array.isArray(repository.bindings) ||
    repository.bindings.length === 0 ||
    repository.bindings.some(({ profile }) => profile !== "github-repository") ||
    !policy ||
    policy.version !== 1 ||
    policy.grants.length === 0 ||
    !isCanonicalRepositoryGrantList(policy.grants) ||
    policy.identity !== admitRepositoryNetworkPolicy(policy.grants, policy.grants)?.identity
  ) {
    return false;
  }
  const repositories = deployment.bindings.filter(({ consumer }) => consumer.kind === "repository");
  const models = deployment.bindings.filter(({ consumer }) => consumer.kind === "model");
  const binding = repositories[0];
  const model = models[0];
  if (
    repositories.length !== 1 ||
    models.length !== 1 ||
    !binding ||
    !model ||
    binding.sourceRef.namespaceId !== revision.namespaceId ||
    binding.sourceRef.kind !== "credential_source" ||
    binding.sourceRef.id === model.sourceRef.id ||
    binding.projection.environment !== "GITHUB_TOKEN" ||
    revision.harnessAuth.method !== "credential_source" ||
    revision.harnessAuth.sourceId !== model.sourceRef.id ||
    revision.harnessAuth.tokenServiceInstanceId === undefined ||
    !bindingUsesHeader(deployment, binding.bindingRef, "authorization") ||
    deployment.networkAccessPolicy.allowed.length === 0
  ) {
    return false;
  }
  const snapshot = revision.credentialSources?.find(
    ({ sourceId }) => sourceId === binding.sourceRef.id,
  );
  return (
    snapshot?.sourceType === "github-app-installation" &&
    snapshot.tokenServiceInstanceId === revision.harnessAuth.tokenServiceInstanceId
  );
}
