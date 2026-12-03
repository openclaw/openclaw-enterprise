import {
  bindingUsesHeader,
  isNativeStagedRepositoryRevision,
} from "@openclaw-enterprise/contracts";
import { admitsFrozenWorkspace } from "./repository-workspace.ts";
import { stagedCredentialPolicies } from "./staged-credential-policy.ts";
import {
  narrowOpenShellRepositoryRoutes,
  openShellRepositoryDeploymentPolicy,
} from "../../credential-proxy/openshell/repository-policy.ts";
import { OpenShellSandboxConfigurationFailure } from "./errors.ts";
import {
  compileOpenShellCredentialPolicy,
  credentialPolicyFailure,
  openShellBindingProviderName,
  openShellNetworksOverlappingCredentialPath,
} from "./credential-policy.ts";

import { compileOpenShellBoundGitRule } from "./git-network-policy.ts";
import { posix } from "node:path";
import { randomUUID } from "node:crypto";
import { OpenShellGatewayUnavailableError } from "../../../backends/openshell/gateway-errors.ts";
import {
  validateNamespaceGatewayResources,
  reconcileNamespaceGateway,
  managedGatewayNamespaceExists,
  ensureNamespaceGatewayIdentity,
  namespaceGatewayExists,
} from "./namespace-gateway.ts";
import {
  managedCredentialAliasesEnvironment,
  managedCredentialEnvironment,
} from "./plugin-runtime.ts";
import {
  STAGED_HARNESS_ACTIVATE,
  STAGED_HARNESS_PREPARE,
  stagedHarnessSupervisor,
} from "./staged-harness.ts";
import {
  openShellRepositoryAccess,
  type OpenShellGitPolicyOverlap,
  type OpenShellGitRuntime,
} from "../../egress-proxy/openshell-git-runtime.ts";
import {
  isCoreNetworkPolicy,
  networkPolicySpecToJson,
  networkPolicyToSdk,
} from "../../kubernetes/network-policy.ts";
import { podQuotaFull, podQuotaRefusal } from "../../kubernetes/pod-quota.ts";
import { unsentManifestFields } from "../../kubernetes/manifest-fields.ts";
import {
  openShellEgressConfiguration,
  type OpenShellProxyOptions,
} from "../../egress-proxy/openshell.ts";
import { deleteOpenShellPreparedGitProviders } from "../../egress-proxy/openshell-prepared-git-provider.ts";
import { openShellExpectedProviderRule } from "../../egress-proxy/openshell-repository-policy-readback.ts";
import {
  AgentId,
  ConfigurationValidationError,
  NamespaceId,
  SandboxNetworkPolicyConfiguration,
  requireConfiguration,
  type ErrorDetail,
} from "@openclaw-enterprise/contracts";
import {
  assertPluginNetworkInspection,
  assertPluginRequestPolicy,
  googleRequestPolicyFromSandbox,
  openShellPluginPolicy,
  verifyPluginRequestGuard,
  verifyManagedPluginRegistration,
} from "./plugin-policy.ts";
import {
  assertNoManagedMcpRouteOverlap,
  managedMcpNetwork,
  openShellManagedMcpPolicies,
  verifyManagedMcpPolicy,
} from "./managed-mcp-policy.ts";
import {
  managedCredentialBinding,
  managedMcpCredentialBinding,
  managedMcpInstalls,
  managedInstallsForReleases,
} from "../../plugin/managed-catalog.ts";
import { managedGoogleInstall } from "../../plugin/google-workspace/install.ts";
import { openShellLogDecisions } from "./log-decisions.ts";
import { qualifyOpenShellCodexArtifactRules } from "./codex-artifacts.ts";
import {
  inspectedWorkspaceNodeRoute,
  inspectedWorkspaceNodeTrustPrelude,
  workspaceNodeNetworkPolicy,
  workspaceNodePathFor,
} from "./workspace-node-policy.ts";
import {
  AGENT_POLICY_PREFIX,
  OPEN_SHELL_STAGED_HTTP_RULE_PREFIX,
  isCredentialFreeAgentL4Rule,
  openShellAgentNetworkRules,
  openShellNetworkRouteMayOverlap,
  openShellPolicyCandidate,
  sameOpenShellPolicy,
} from "./policy.ts";
import type {
  SandboxNetworkGrant,
  SandboxNetworkPolicyScope,
  RepositoryNetworkPolicy,
  ProtectedCodexArtifactPolicyAdmission,
  SandboxPolicySnapshot,
  SandboxPolicyObservation,
  SandboxPolicyRecommendations,
  SandboxPolicyRecommendation,
} from "@openclaw-enterprise/contracts";
import {
  asRecord,
  canonicalWorkspaceNodeTlsFingerprint,
  validateWorkspaceNodeSetupSecret,
  WorkspaceNodeSetupValidationError,
  type WorkspaceNodeSetupEnvelope,
  immutableCopy,
  isNonEmptyString,
  MAX_TIMER_DELAY_MS,
  sha256Hex,
} from "@openclaw-enterprise/utils";
import {
  KubernetesObjectApi,
  type KubernetesObject,
  type V1Deployment,
  type V1NetworkPolicySpec,
  PatchStrategy,
} from "@kubernetes/client-node";
import {
  ActivationFailedError,
  ActivationPendingError,
  ConfigurationHarnessError,
  configurationSettingMessage,
  DependencyUnavailableError,
  RuntimeLogsForbiddenByClusterError,
  RuntimeLogsSandboxNotFoundError,
  SandboxNamespaceRefusedError,
  SandboxNamespacePendingError,
  SandboxNetworkPolicyConflictError,
  SandboxPodQuotaExceededError,
  SandboxRevisionUnsupportedError,
  SandboxRepositoryRecipientUnverifiedError,
  SandboxWorkspaceSetupRefusedError,
  TransientDependencyError,
} from "@openclaw-enterprise/occ";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  AgentRevision,
  CredentialDeploymentTarget,
  CredentialProjection,
  EgressInstallation,
  ProxyPlan,
  Backend,
  HarnessWorkloadRequirements,
  KubernetesNamespacedResource,
  Namespace,
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
  SandboxDriver,
  SandboxHarnessEndpoint,
  SandboxHarnessContext,
  SandboxHarnessObservation,
  SandboxHarnessStatus,
  SandboxHarnessStatusContext,
  SandboxHarnessWithdrawalContext,
  SandboxLogChunk,
  SandboxLogContext,
  SandboxLogRequest,
  SandboxNamespaceContext,
  SandboxResourceRef,
  SandboxHarnessLostCode,
} from "@openclaw-enterprise/contracts";
import {
  isOpenShellProviderName,
  openShellProviderName,
  openShellSourceCredentialEnvironment,
  openShellWorkspaceName,
  type OpenShellGateway,
} from "../../../backends/openshell/backend.ts";
import {
  confirmSandboxAbsent,
  gatewayIdentityRefusal,
  openShellSandboxLogReader,
  openShellSandboxObserver,
  type OpenShellGatewayClient,
  type OpenShellProviderProfile,
  type OpenShellProviderResponse,
  type OpenShellStoredProviderProfile,
  type OpenShellSandboxCreateRequest,
  type OpenShellSandboxResponse,
  type OpenShellWorkspaceResponse,
  OpenShellRequestReplayRefusedError,
  OpenShellProviderAlreadyExistsError,
  OpenShellSandboxAlreadyExistsError,
  OpenShellWorkspaceAlreadyExistsError,
  toProtobufStruct,
} from "../../../backends/openshell/gateway-client.ts";
import { OpenShellServiceTransportError } from "../../../backends/openshell/service-transport.ts";
import {
  CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT,
  RUNTIME_WRAPPER_COMMAND,
} from "../../compute/kubernetes/runtime-entrypoints.ts";
import { harnessWorkspacePreparationScript } from "../../compute/kubernetes/harness/workspace-preparation.ts";
import {
  compareResourceQuantities,
  isNonNegativeResourceQuantity,
} from "../../compute/kubernetes/resource-quantities.ts";
import { nodeProgramArguments, prependNodeProgramArguments } from "../../compute/node-program.ts";
import {
  requireWorkspaceSetupConfiguration,
  WORKSPACE_SETUP_NATIVE_FAILED_EXIT_STATUS,
  WORKSPACE_SETUP_NATIVE_TIMEOUT_EXIT_STATUS,
  WORKSPACE_SETUP_REFUSED_EXIT_STATUS,
  WORKSPACE_SETUP_RUNTIME_WITH_VERIFY_EXISTING,
} from "../../compute/workspace-setup-runtime.ts";
import {
  COMPUTE_RELEASE_PROFILE,
  HARNESS_EGRESS_ENROLLMENT_PATH,
  harnessEgressEnrollment,
} from "../../compute/egress-enrollment.ts";

type ConfigurationRecord = Readonly<Record<string, unknown>>;

export interface OpenShellKubernetesNetworkPeer {
  readonly namespaceName: string;
  readonly podLabels: Readonly<Record<string, string>>;
}

export interface OpenShellNetworkEndpoint {
  readonly host: string;
  readonly ports: readonly number[];
  readonly protocol?: string;
  readonly tls?: "skip" | "terminate";
  readonly enforcement?: "enforce" | "audit";
  readonly access?: "read_only" | "read_write" | "full";
}

export interface OpenShellNetworkPolicyRule {
  readonly name: string;
  readonly endpoints: readonly OpenShellNetworkEndpoint[];
  readonly binaries: readonly OpenShellNetworkBinary[];
}

export interface OpenShellNetworkBinary {
  readonly path: string;
}

type AgentResourceQuantities = Readonly<Partial<Record<"cpu" | "memory", string>>>;

interface OpenShellAgentResourceOverride {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly requests: AgentResourceQuantities;
  readonly limits: AgentResourceQuantities;
}

export interface OpenShellSandboxDriverOptions {
  readonly egress?: OpenShellProxyOptions;
  /** OCE integration strategy; omitted selects legacy. */
  readonly integrationMode?: "service" | "legacy";
  /** Legacy workspace resources and readiness policy; the `openshell` Backend owns the gateway connection. */
  readonly gateway: {
    /** Exact HTTPS endpoint of the registered OCE request guard. */
    readonly managedPluginMiddleware?: string;
    readonly operatorNamespaceLabels?: Readonly<Record<string, string>>;
    readonly readiness?: {
      readonly serviceName: string;
      readonly podSelector: Readonly<Record<string, string>>;
      readonly timeoutMs: number;
      readonly pollIntervalMs?: number;
    };
    readonly operatorWorkspaceResources?: readonly KubernetesNamespacedResource[];
    readonly namespaceGatewayResources?: readonly KubernetesNamespacedResource[];
    readonly networkPolicyResources?: readonly KubernetesNamespacedResource[];
  };
  readonly kubernetes: {
    readonly serviceAccount: { readonly mode: "gatewayConfigured" };
    readonly sandboxDataMount: {
      readonly claimName?: string;
      readonly subPath: string;
      readonly mountPath: string;
      readonly readOnly: boolean;
    };
    readonly agentResources?: ConfigurationRecord;
    readonly agentResourceOverrides?: readonly OpenShellAgentResourceOverride[];
    readonly userNamespaces?: boolean;
  };
  readonly policy: {
    readonly filesystem?: {
      readonly includeWorkdir?: boolean;
      readonly readOnly?: readonly string[];
      readonly readWrite?: readonly string[];
    };
    readonly landlockCompatibility?: "hard_requirement";
    readonly process: {
      readonly runAsUser: string;
      readonly runAsGroup: string;
    };
    readonly networkPolicies: readonly OpenShellNetworkPolicyRule[];
    readonly codexArtifactRuleNames?: readonly string[];
  };
  readonly sandboxNamePrefix?: string;
  readonly startupDelayMs?: number;
  readonly logLevel?: string;
  readonly providers?: readonly string[];
}

export interface OpenShellSandboxDriverSelection {
  readonly runtimeAudit?: {
    bind(revision: Readonly<AgentRevision>, sandboxId: string): Promise<void>;
    unbind(revision: Readonly<AgentRevision>): Promise<void>;
  };
  readonly openShellGit?: OpenShellGitRuntime;
  readonly operatorOwnedKubernetesResources?: boolean;
  readonly stagedRepositoryPolicy?: boolean;
  readonly id?: string;
  readonly implementation?: string;
  readonly backend: Backend<OpenShellGateway>;
}

const GRPC_NOT_FOUND = 5;
const GRPC_PERMISSION_DENIED = 7;
const GRPC_UNAUTHENTICATED = 16;

/**
 * OpenShell's refusal of OCC's own gateway identity during a Namespace step, which the
 * gateway client passes through as the raw gRPC error: retrying cannot help until an
 * operator fixes the identity's token or permissions, so Compute fails the step at once
 * instead of spending attempts on it, and its reason names the gRPC code (finding 1390).
 * UNAVAILABLE and DEADLINE_EXCEEDED keep their retryable gateway failure.
 */
function namespaceRefusal(error: unknown): unknown {
  const record = asRecord(error);
  // grpc-js ServiceError: a numeric status code and a string details field.
  const code = typeof record?.details === "string" ? record.code : undefined;
  const name =
    code === GRPC_PERMISSION_DENIED
      ? "PERMISSION_DENIED"
      : code === GRPC_UNAUTHENTICATED
        ? "UNAUTHENTICATED"
        : undefined;
  return name === undefined
    ? error
    : new SandboxNamespaceRefusedError(
        `OpenShell refused the controller gateway identity with gRPC ${name}.`,
        { cause: error },
      );
}

const NETWORK_TLS_MODES: Readonly<
  Record<NonNullable<OpenShellNetworkEndpoint["tls"]>, string | undefined>
> = Object.freeze({
  skip: "NETWORK_TLS_MODE_SKIP",
  // OpenShell rejects deprecated NETWORK_TLS_MODE_TERMINATE; omitting tls selects
  // NETWORK_TLS_MODE_UNSPECIFIED (automatic TLS detection and termination).
  terminate: undefined,
});
const NETWORK_ENFORCEMENT_MODES = Object.freeze({
  enforce: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
  audit: "NETWORK_ENFORCEMENT_MODE_AUDIT",
});
const NETWORK_ACCESS_PRESETS = Object.freeze({
  read_only: "NETWORK_ACCESS_PRESET_READ_ONLY",
  read_write: "NETWORK_ACCESS_PRESET_READ_WRITE",
  full: "NETWORK_ACCESS_PRESET_FULL",
});

function optionalEnumValue(
  value: unknown,
  values: Readonly<Record<string, string | undefined>>,
  description: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const key = nonempty(value, description);
  if (!Object.hasOwn(values, key)) {
    throw new OpenShellSandboxConfigurationFailure(
      `${description} must be one of: ${Object.keys(values).join(", ")}.`,
    );
  }
  return values[key];
}

const DEFAULT_SANDBOX_NAME_PREFIX = "sb";
const OPENSHELL_MAX_SANDBOX_NAME_LENGTH = 19;
const OPENSHELL_MANAGED_BY_LABEL = "app.kubernetes.io/managed-by";
const OPENSHELL_NAMESPACE_LABEL = "openclaw.dev/namespace";
const OPENSHELL_NAMESPACE_ID_LABEL = "openclaw.dev/namespace-id";
const OPENSHELL_MANAGED_BY = "openclaw-enterprise";
/**
 * The gateway's Kubernetes driver `allowed_pod_labels` must admit every key this Driver
 * forwards as `template.labels`: Compute's ownership and selector labels on the Harness Pod.
 * The development profile repeats this list in internal/occdev/openshell.go.
 */
export const OPENSHELL_HARNESS_POD_LABEL_ALLOWLIST: readonly string[] = Object.freeze([
  "openclaw.dev/*",
  "app.kubernetes.io/name",
  "app.kubernetes.io/managed-by",
]);
/** OpenShell's supervisor Pod labels (pinned `sandbox_runtime.rs` `control_labels`). */
const OPENSHELL_SANDBOX_ID_LABEL = "openshell.ai/sandbox-id";
const OPENSHELL_BOUNDARY_ROLE_LABEL = "openshell.ai/boundary-role";
const KUBERNETES_LABEL_VALUE = /^[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/;
const OPENSHELL_RUNTIME_ROOT = "/sandbox/.openclaw-runtime";
const SCRATCH_WORKSPACE_PATH = "/sandbox/scratch";
const OPENSHELL_HOME = `${OPENSHELL_RUNTIME_ROOT}/home`;
const OPENSHELL_WORKSPACE_MOUNTS = "/sandbox/.openclaw-mounts";
const OPENSHELL_WORKSPACE_STATE_DIRECTORY = "state";
// OpenShell probes TMPDIR before the Harness entrypoint can create a nested directory.
const OPENSHELL_TEMPORARY = "/tmp";
/**
 * OpenShell owns the filesystem, network and credential boundary. The Codex bridge selects
 * the explicit full-access profile, subject to native account policy, to avoid nesting a
 * bubblewrap sandbox. Keep human approval through the explicit user reviewer.
 * Recheck against the pinned OpenClaw config-options.ts on upgrades.
 */
export const OPENSHELL_CODEX_APP_SERVER_POLICY = Object.freeze({
  sandbox: "danger-full-access",
  approvalsReviewer: "user",
} as const);
const OPENSHELL_DEFAULT_READ_ONLY_PATHS = Object.freeze([
  "/bin",
  "/usr",
  "/lib",
  "/proc",
  "/dev/urandom",
  "/etc",
  "/var/log",
  "/app",
  "/opt/devtools",
]);
const OPENSHELL_DEFAULT_READ_WRITE_PATHS = Object.freeze(["/tmp", "/dev/null"]);
const APP_SERVER_PORT_ENVIRONMENT = "APP_SERVER_PORT";
const APP_TOKEN_SHA_ENVIRONMENT = "APP_TOKEN_SHA";
const PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT = "OPENCLAW_PLUGIN_RUNTIME_MANIFEST";
const PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT = "OPENCLAW_PLUGIN_CODEX_CONFIG_TOML";
const WORKSPACE_NODE_SETUP_ENVIRONMENT = "OPENCLAW_NODE_SETUP_CODE";
const WORKSPACE_NODE_ROUTE_ENVIRONMENT = "OCE_INSPECTED_WORKSPACE_NODE_URL";
const WORKSPACE_NODE_ENVELOPE_ENVIRONMENT = "OPENCLAW_NODE_SETUP_ENVELOPE";
const WORKSPACE_NODE_ENVELOPE_FILE = "node-setup.json";
const WORKSPACE_NODE_SETUP_CONFIG = "node_setup_json";
const WORKSPACE_NODE_CA_ENVIRONMENT = "OPENCLAW_NODE_CA_PEM";
const WORKSPACE_NODE_CA_PATH_ENVIRONMENT = "OPENCLAW_NODE_CA_PATH";
const WORKSPACE_NODE_CA_FILE = "node-ca.pem";
const RUNTIME_PROFILE_IDS = {
  codex: "oce-codex-runtime",
  openclaw: "oce-openclaw-runtime",
} as const;
const RUNTIME_PROFILE_MANAGED_ANNOTATION = "openclaw.dev/managed-by";
const RUNTIME_PROFILE_MANAGED_VALUE_PREFIX = `${OPENSHELL_MANAGED_BY}:`;
const RUNTIME_PROVIDER_AGENT_LABEL = "openclaw.dev/agent-id";
const RUNTIME_PROVIDER_REVISION_LABEL = "openclaw.dev/revision-id";
const MAX_PROVIDER_FILE_BYTES = 65_536;
const MAX_PROVIDER_FILES_BYTES = 262_144;
const MAX_SANDBOX_STARTUP_DELAY_MS = 120_000;
const OPERATOR_WORKSPACE_RESOURCE_VERSIONS = Object.freeze({
  ServiceAccount: "v1",
  Role: "rbac.authorization.k8s.io/v1",
  RoleBinding: "rbac.authorization.k8s.io/v1",
  NetworkPolicy: "networking.k8s.io/v1",
});

function nonempty(value: unknown, description: string): string {
  if (!isNonEmptyString(value)) {
    throw new OpenShellSandboxConfigurationFailure(`${description} must be a nonempty string.`);
  }
  return value;
}

function configurationObject(value: unknown, description: string): ConfigurationRecord {
  const object = asRecord(value);
  if (object === undefined) {
    throw new OpenShellSandboxConfigurationFailure(`${description} must be an object.`);
  }
  return object;
}

function optionalAgentConfiguration(
  value: OpenClawConfigurationValue | undefined,
  description: string,
): Readonly<Record<string, OpenClawConfigurationValue>> {
  return value === undefined
    ? {}
    : (configurationObject(value, description) as Readonly<
        Record<string, OpenClawConfigurationValue>
      >);
}

/** OpenClaw resolves entry keys case-insensitively, so `Main` also names the main Agent. */
function pinMainAgentWorkspace(
  value: OpenClawConfigurationValue,
  workspace: string,
): Readonly<Record<string, OpenClawConfigurationValue>> {
  const entries = optionalAgentConfiguration(value, "OpenShell Agent entries");
  return Object.fromEntries(
    Object.entries(entries).map(([id, entry]) =>
      id.toLowerCase() === "main"
        ? [
            id,
            {
              ...optionalAgentConfiguration(entry, "OpenShell main Agent entry"),
              workspace,
            },
          ]
        : [id, entry],
    ),
  );
}

function labels(value: Readonly<Record<string, string>>, description: string): void {
  if (asRecord(value) === undefined || Object.keys(value).length === 0) {
    throw new OpenShellSandboxConfigurationFailure(
      `${description} must contain at least one label.`,
    );
  }
  for (const [key, entry] of Object.entries(value)) {
    nonempty(key, `${description} key`);
    nonempty(entry, `${description}.${key}`);
  }
}

function port(value: unknown, description: string): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65_535) {
    throw new OpenShellSandboxConfigurationFailure(`${description} must be a valid TCP port.`);
  }
  return Number(value);
}

function validateKubernetesResource(value: unknown, path: string): void {
  const resource = asRecord(value);
  const metadata = asRecord(resource?.metadata);
  if (
    resource === undefined ||
    typeof resource.apiVersion !== "string" ||
    typeof resource.kind !== "string" ||
    metadata === undefined ||
    typeof metadata.name !== "string" ||
    metadata.name.trim().length === 0
  ) {
    throw new OpenShellSandboxConfigurationFailure(`${path} must be a Kubernetes resource object.`);
  }
  if (resource.kind === "Secret") {
    throw new OpenShellSandboxConfigurationFailure(
      `${path} must not contain OpenShell credential-bearing Secrets.`,
    );
  }
}

/** Configuration is a wire manifest: the client alias would drop or hide ingress sources. */
function refuseIngressAlias(value: unknown, pointer: string): void {
  const resource = asRecord(value);
  const ingress = asRecord(resource?.spec)?.ingress;
  if (resource === undefined || !isCoreNetworkPolicy(resource) || !Array.isArray(ingress)) {
    return;
  }
  for (const [index, rule] of ingress.entries()) {
    const fields = asRecord(rule);
    if (fields === undefined) {
      throw new ConfigurationValidationError([
        {
          path: `${pointer}/spec/ingress/${index}`,
          code: "INVALID_VALUE",
          message: "Write each NetworkPolicy ingress rule as an object.",
        },
      ]);
    }
    if (Object.hasOwn(fields, "_from")) {
      throw new ConfigurationValidationError([
        {
          path: `${pointer}/spec/ingress/${index}/_from`,
          code: "INVALID_VALUE",
          message: "Name NetworkPolicy ingress sources with the Kubernetes field from.",
        },
      ]);
    }
  }
}

/** Refuse fields the client would drop or change, before they could widen a rule (finding 3111). */
function refuseUnsentFields(value: unknown, list: string, index: number): void {
  const fields = unsentManifestFields(value as KubernetesNamespacedResource);
  if (fields.length === 0) {
    return;
  }
  const item = `/gateway/${list}/${index}`;
  throw new ConfigurationValidationError(
    fields.map((field) => ({
      // ErrorDetail bounds paths and messages to 512 characters.
      path: item.length + field.length <= 512 ? `${item}${field}` : item,
      code: "INVALID_VALUE",
      // The write-only list is reported at its own path, so the message names the field.
      message:
        field === ""
          ? `The Kubernetes client cannot serialize item ${index}. Use the Kubernetes field types.`
          : `The Kubernetes client does not send item ${index} field ${field.length > 384 ? `${field.slice(0, 384)}...` : field} as written. Use the Kubernetes field name and type.`,
    })) as [ErrorDetail, ...ErrorDetail[]],
  );
}

function validateOperatorWorkspaceResource(value: unknown, path: string): void {
  validateKubernetesResource(value, path);
  const resource = value as KubernetesNamespacedResource;
  const expected =
    OPERATOR_WORKSPACE_RESOURCE_VERSIONS[
      resource.kind as keyof typeof OPERATOR_WORKSPACE_RESOURCE_VERSIONS
    ];
  if (expected === undefined || resource.apiVersion !== expected) {
    throw new OpenShellSandboxConfigurationFailure(
      `${path} must be a workspace-chart ServiceAccount, Role, RoleBinding, or NetworkPolicy.`,
    );
  }
}

function validateWorkspaceMount(mount: {
  readonly claimName: string;
  readonly subPath: string;
  readonly mountPath: string;
  readonly readOnly: boolean;
}): void {
  nonempty(mount.claimName, "Workspace mount claimName");
  const subPath = nonempty(mount.subPath, "Workspace mount subPath");
  if (subPath === "/" || subPath.startsWith("/") || subPath.includes("..")) {
    throw new OpenShellSandboxConfigurationFailure("Workspace mounts must use exact PVC subpaths.");
  }
  const mountPath = nonempty(mount.mountPath, "Workspace mount path");
  if (!mountPath.startsWith("/")) {
    throw new OpenShellSandboxConfigurationFailure("Workspace mount path must be absolute.");
  }
  if (typeof mount.readOnly !== "boolean") {
    throw new OpenShellSandboxConfigurationFailure("Workspace mount readOnly must be explicit.");
  }
}

function validateSandboxDataMount(mount: {
  readonly claimName?: string;
  readonly subPath: string;
  readonly mountPath: string;
  readonly readOnly: boolean;
}): void {
  if (mount.claimName !== undefined) {
    nonempty(mount.claimName, "OpenShell sandboxDataMount claimName");
  }
  const subPath = nonempty(mount.subPath, "OpenShell sandboxDataMount subPath");
  if (subPath === "." || subPath === "/" || subPath.startsWith("/") || subPath.includes("..")) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount must use an exact PVC subpath.",
    );
  }
  const mountPath = nonempty(mount.mountPath, "OpenShell sandboxDataMount mountPath");
  if (!mountPath.startsWith("/sandbox/")) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount must mount an approved PVC subpath under /sandbox.",
    );
  }
  if (typeof mount.readOnly !== "boolean") {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount readOnly must be explicit.",
    );
  }
}

function environment(
  requirements: HarnessWorkloadRequirements,
  providerEnvironment: ReadonlySet<string> = new Set(),
  workspacePath = "/sandbox/enterprise",
  workspaceMountPaths: ReadonlyMap<string, string> = new Map(),
  harnessHome = OPENSHELL_HOME,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of requirements.environment) {
    if (entry.name === WORKSPACE_NODE_ROUTE_ENVIRONMENT || providerEnvironment.has(entry.name)) {
      continue;
    }
    if ("valueFrom" in entry) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
        `OpenShell cannot receive secretKeyRef environment ${entry.name}; upstream Secret projection support is required.`,
      );
    }
    // Account claims are opaque data, not paths inside the Harness filesystem.
    result[nonempty(entry.name, "Environment variable name")] =
      entry.name === "OCE_CODEX_CHATGPT_ACCOUNT"
        ? entry.value
        : (workspaceMountPaths.get(entry.value) ??
          entry.value.replaceAll(/\/home\/node(\/|$)/g, `${harnessHome}$1`));
  }
  result.HOME = harnessHome;
  result.TMPDIR = OPENSHELL_TEMPORARY;
  result.OPENCLAW_WORKSPACE_DIR = workspacePath;
  return result;
}

function stagedGitClientEnvironment(
  grants: readonly { readonly repository: string }[],
): Record<string, string> {
  const settings: [string, string][] = [
    ["credential.helper", ""],
    ["credential.useHttpPath", "true"],
    ["http.sslVerify", "true"],
    ["http.followRedirects", "false"],
    ...grants.map(({ repository }): [string, string] => {
      // Quote the exact saved path even though Repository admission accepts only canonical slugs.
      const path = `'${`${repository}.git`.replaceAll("'", "'\\''")}'`;
      const helper =
        '!f() { test "$1" = get || exit 0; protocol= host= path=; ' +
        'while IFS= read -r field && test -n "$field"; do ' +
        'case "$field" in protocol=*) protocol=${field#protocol=};; host=*) host=${field#host=};; path=*) path=${field#path=};; esac; done; ' +
        `test "$protocol" = https && test "$host" = github.com && test "$path" = ${path} && test -n "$GITHUB_TOKEN" || exit 0; ` +
        "printf '%s\\n' 'username=x-access-token' \"password=$GITHUB_TOKEN\"; }; f";
      return [`credential.https://github.com/${repository}.git.helper`, helper];
    }),
  ];
  return Object.fromEntries([
    ["GIT_TERMINAL_PROMPT", "0"],
    ["GIT_CONFIG_COUNT", String(settings.length)],
    ...settings.flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ]);
}

/** The status read uses only the Harness port of its requirements, so a stop needs no others. */
export type OpenShellHarnessStatusContext = Omit<SandboxHarnessStatusContext, "requirements"> & {
  readonly requirements: Pick<HarnessWorkloadRequirements, "environment">;
};

// Served by a Codex Harness wrapper that holds a startup failure (runtime-entrypoints.ts).
const HARNESS_RUNTIME_STATUS_PATH = "/openclaw/runtime/status";

function harnessPort(requirements: Pick<HarnessWorkloadRequirements, "environment">): number {
  const entry = requirements.environment.find(
    (candidate) => candidate.name === APP_SERVER_PORT_ENVIRONMENT,
  );
  if (entry === undefined || "valueFrom" in entry) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell requires a literal APP_SERVER_PORT for create-time service exposure.",
    );
  }
  return port(Number(entry.value), "OpenShell APP_SERVER_PORT");
}

// OpenShell replaces the Sandbox runtime whenever the Harness main process exits while the
// Sandbox is active. A signalled Harness exits 0 through tini, so ON_FAILURE would leave it
// down. Stop and delete discard the exit, so the policy never fights a revision shutdown.
// A deleted or evicted Pod is an infrastructure error that OpenShell never restarts.
const SANDBOX_RESTART_POLICY = "SANDBOX_RESTART_POLICY_ALWAYS";
// Adoption compares specs exactly. Sandboxes created before OCC set the policy were stored as
// NEVER (OpenShell normalizes an unset policy), and they stay adoptable for their revision.
// GetSandbox never returns UNSPECIFIED; it and an absent field are accepted defensively.
const ADOPTABLE_RESTART_POLICIES: ReadonlySet<string | number | undefined> = new Set([
  undefined,
  "SANDBOX_RESTART_POLICY_UNSPECIFIED",
  0,
  "SANDBOX_RESTART_POLICY_NEVER",
  1,
  SANDBOX_RESTART_POLICY,
  3,
]);

// A Sandbox in one of these phases never serves the revision again.
const STOPPED_SANDBOX_PHASES: ReadonlySet<string | number> = new Set([
  "SANDBOX_PHASE_STOPPING",
  "SANDBOX_PHASE_STOPPED",
  "SANDBOX_PHASE_COMPLETED",
  6,
  7,
  9,
]);

// GetSandbox phases, by enum name and number, of a Sandbox that no longer serves its
// revision. ERROR covers a deleted or evicted Pod and a failed Harness main process;
// COMPLETED is a Harness main process that exited 0 while the supervisor stays up. Both
// Harness exits now restart (STARTING), except on Sandboxes an older controller stored as NEVER.
const LOST_SANDBOX_PHASES: ReadonlyMap<string | number, SandboxHarnessLostCode> = new Map<
  string | number,
  SandboxHarnessLostCode
>([
  ["SANDBOX_PHASE_ERROR", "SANDBOX_FAILED"],
  [3, "SANDBOX_FAILED"],
  ["SANDBOX_PHASE_DELETING", "SANDBOX_DELETING"],
  [4, "SANDBOX_DELETING"],
  ["SANDBOX_PHASE_STOPPING", "SANDBOX_STOPPED"],
  [6, "SANDBOX_STOPPED"],
  ["SANDBOX_PHASE_STOPPED", "SANDBOX_STOPPED"],
  [7, "SANDBOX_STOPPED"],
  ["SANDBOX_PHASE_COMPLETED", "HARNESS_EXITED"],
  [9, "HARNESS_EXITED"],
]);
const STARTING_SANDBOX_PHASES: ReadonlySet<string | number> = new Set([
  "SANDBOX_PHASE_PROVISIONING",
  1,
  "SANDBOX_PHASE_STARTING",
  8,
]);

/**
 * Maps the revision's own GetSandbox record (or its absence) to a Harness observation.
 * OpenShell also answers NOT_FOUND to conceal a Sandbox from an identity outside its
 * Workspace, so `SANDBOX_MISSING` covers a Workspace OCC can no longer read.
 */
export function harnessObservation(
  sandbox:
    | {
        readonly phase?: string | number;
        readonly exitCode?: number;
        readonly restartCount?: number;
      }
    | undefined,
): SandboxHarnessObservation {
  if (sandbox === undefined) {
    return Object.freeze({ state: "lost", code: "SANDBOX_MISSING" });
  }
  const phase = sandbox.phase ?? "";
  const lost = LOST_SANDBOX_PHASES.get(phase);
  if (lost !== undefined) {
    return Object.freeze({ state: "lost", code: lost });
  }
  if (phase === "SANDBOX_PHASE_READY" || phase === 2) {
    return Object.freeze({ state: "running" });
  }
  // The gateway's own test for a policy restart (`is_automatic_restart_transition`): STARTING
  // with the exited process's code kept and a restart number. A first start, and a Sandbox an
  // operator restarted, clear both, so they stay plain `starting`.
  const { exitCode, restartCount } = sandbox;
  if (
    (phase === "SANDBOX_PHASE_STARTING" || phase === 8) &&
    exitCode !== undefined &&
    Number.isSafeInteger(exitCode) &&
    restartCount !== undefined &&
    Number.isSafeInteger(restartCount) &&
    restartCount > 0
  ) {
    return Object.freeze({
      state: "starting",
      code: "HARNESS_RESTARTING",
      exitCode,
      restarts: restartCount,
    });
  }
  return STARTING_SANDBOX_PHASES.has(phase)
    ? Object.freeze({ state: "starting" })
    : Object.freeze({ state: "unknown" });
}

// OpenShell keeps a request_id whose create errored server-side unresolved forever, so a
// revision's create moves to its next request_id once the gateway refuses the current one
// and no Sandbox exists. The gateway's own admission records are the attempt counter, and
// the bound caps the records one revision can leave unresolved.
const MAX_CREATE_REQUEST_IDS = 16;

function revisionUuid(revisionId: string): string {
  const match = /^rev_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/.exec(revisionId);
  if (match === null) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell requires an Agent revision ID containing a stable UUID.",
    );
  }
  return match[1]!;
}

// An exposed Harness port (the Codex app-server, or the port a dedicated OpenClaw
// worker serves a held startup failure on) is authenticated by the transport
// token's verifier only; the raw token never enters the Sandbox.
function harnessTransportVerifier(requirements: HarnessWorkloadRequirements): void {
  const verifier = requirements.environment.filter(
    (entry) => entry.name === APP_TOKEN_SHA_ENVIRONMENT,
  );
  if (
    verifier.length !== 1 ||
    "valueFrom" in verifier[0]! ||
    !/^[a-f0-9]{64}$/.test(verifier[0]!.value)
  ) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
      "OpenShell dedicated Harness exposure requires one literal APP_TOKEN_SHA verifier.",
    );
  }
  if (requirements.environment.some((entry) => entry.name === "APP_SERVER_TOKEN")) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
      "OpenShell dedicated Harness exposure cannot receive APP_SERVER_TOKEN.",
    );
  }
}

// Native OpenClaw exposes its Harness port only when Compute asks for one: a worker
// provisioned before that request keeps its outbound-only Sandbox.
function exposesHarnessPort(requirements: HarnessWorkloadRequirements, codex: boolean): boolean {
  return (
    codex ||
    requirements.environment.some(
      (entry) => entry.name === APP_SERVER_PORT_ENVIRONMENT && !("valueFrom" in entry),
    )
  );
}

interface HarnessRuntimeFiles {
  readonly config: Readonly<Record<string, string>>;
  readonly profile: OpenShellProviderProfile;
}

const runtimeFileProviderNetwork = { credentials: [], endpoints: [], binaries: [] } as const;

function harnessRuntimeFiles(
  requirements: HarnessWorkloadRequirements,
  harnessId: keyof typeof RUNTIME_PROFILE_IDS,
  plan?: ProxyPlan,
): HarnessRuntimeFiles {
  const codex = harnessId === "codex";
  const expected = new Map(
    codex
      ? [
          ["runtime.json", PLUGIN_RUNTIME_MANIFEST_ENVIRONMENT],
          ["config.toml", PLUGIN_RUNTIME_CODEX_CONFIG_ENVIRONMENT],
        ]
      : [],
  );
  const files = requirements.files ?? [];
  if (
    files.length !== expected.size ||
    files.some(
      (file) =>
        expected.get(file.name) !== file.environmentVariable ||
        !isNonEmptyString(file.content) ||
        Buffer.byteLength(file.content, "utf8") > MAX_PROVIDER_FILE_BYTES,
    ) ||
    files.reduce((total, file) => total + Buffer.byteLength(file.content, "utf8"), 0) >
      MAX_PROVIDER_FILES_BYTES
  ) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_HARNESS_UNSUPPORTED",
      codex
        ? "OpenShell dedicated Codex requires its exact bounded plugin-runtime files."
        : "OpenShell dedicated OpenClaw cannot receive Codex plugin-runtime files.",
    );
  }
  if (codex) {
    const runtime = files.find((file) => file.name === "runtime.json")!;
    let manifest: ConfigurationRecord;
    try {
      manifest = configurationObject(JSON.parse(runtime.content), "Codex plugin-runtime manifest");
    } catch {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell dedicated Codex requires a valid plugin-runtime manifest.",
      );
    }
    if (
      !isDeepStrictEqual(
        manifest.egressEnrollment,
        plan === undefined ? undefined : harnessEgressEnrollment(plan),
      ) ||
      (plan !== undefined && manifest.providerTools !== "none")
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Protected Harness startup must match the admitted egress plan.",
      );
    }
    configurationObject(manifest.selections, "Codex plugin-runtime selections");
    if (manifest.repositoryBrokerNetworkPolicy !== undefined) {
      throw new SandboxRepositoryRecipientUnverifiedError();
    }
    if (manifest.kind !== "codex") {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell dedicated Codex requires a Codex plugin-runtime manifest.",
      );
    }
  }
  const nodeCaEntries = requirements.environment.filter(
    (entry) => entry.name === WORKSPACE_NODE_CA_ENVIRONMENT,
  );
  if (
    nodeCaEntries.length > 1 ||
    nodeCaEntries.some(
      (entry) =>
        "valueFrom" in entry || Buffer.byteLength(entry.value, "utf8") > MAX_PROVIDER_FILE_BYTES,
    )
  ) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_HARNESS_UNSUPPORTED",
      "OpenShell requires at most one bounded literal workspace-node CA bundle.",
    );
  }
  const nodeCa = nodeCaEntries[0];
  const config = Object.freeze({
    ...Object.fromEntries(
      files.map((file) => [
        file.name === "runtime.json" ? "runtime_json" : "config_toml",
        file.content,
      ]),
    ),
    [WORKSPACE_NODE_SETUP_CONFIG]: "{}",
    node_ca_pem: nodeCa === undefined || "valueFrom" in nodeCa ? "" : nodeCa.value,
  });
  const profileBase: Omit<OpenShellProviderProfile, "annotations"> = {
    id: RUNTIME_PROFILE_IDS[harnessId],
    displayName: `${codex ? "Codex" : "OpenClaw"} runtime files (OpenClaw Enterprise)`,
    category: "PROVIDER_PROFILE_CATEGORY_OTHER",
    credentials: runtimeFileProviderNetwork.credentials,
    files: [
      ...files.map((file) => ({
        path: file.name,
        content: `{{config.${file.name === "runtime.json" ? "runtime_json" : "config_toml"}}}`,
        environmentVariable: file.environmentVariable,
      })),
      {
        path: WORKSPACE_NODE_ENVELOPE_FILE,
        content: "{{config.node_setup_json}}",
        environmentVariable: WORKSPACE_NODE_ENVELOPE_ENVIRONMENT,
      },
      {
        path: WORKSPACE_NODE_CA_FILE,
        content: "{{config.node_ca_pem}}",
        environmentVariable: WORKSPACE_NODE_CA_PATH_ENVIRONMENT,
      },
    ],
    // Ownership hashes this object in its historical field order.
    endpoints: runtimeFileProviderNetwork.endpoints,
    binaries: runtimeFileProviderNetwork.binaries,
    inferenceCapable: false,
  };
  return {
    config,
    profile: {
      ...profileBase,
      annotations: {
        // TODO(openshell-stable-profile-hash): Separate ownership and digest after the
        // pinned OpenShell release canonicalizes protobuf map fields before hashing them.
        [RUNTIME_PROFILE_MANAGED_ANNOTATION]:
          RUNTIME_PROFILE_MANAGED_VALUE_PREFIX + sha256Hex(JSON.stringify(profileBase)),
      },
    },
  };
}

function isManagedRuntimeProfile(profile: OpenShellStoredProviderProfile): boolean {
  return (
    profile.annotations[RUNTIME_PROFILE_MANAGED_ANNOTATION]?.startsWith(
      RUNTIME_PROFILE_MANAGED_VALUE_PREFIX,
    ) ?? false
  );
}

export interface WorkspaceNodeBinding {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly tls: boolean;
  readonly inspected?: true;
  readonly nativeWorker?: true;
}

interface HarnessRuntimeCredentialMaterial {
  readonly credentials: Readonly<Record<string, string>>;
  readonly credentialExpirationTimes: Readonly<Record<string, string>>;
  readonly config: Readonly<Record<string, string>>;
  readonly binding?: WorkspaceNodeBinding;
}

export async function harnessRuntimeCredentials(
  context: SandboxHarnessContext,
): Promise<HarnessRuntimeCredentialMaterial> {
  const projected = context.requirements.environment.filter((entry) => "valueFrom" in entry);
  const routes = context.requirements.environment.filter(
    ({ name }) => name === WORKSPACE_NODE_ROUTE_ENVIRONMENT,
  );
  const scoped = context.revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined;
  if (projected.length === 0 && routes.length === 0) {
    return { credentials: {}, credentialExpirationTimes: {}, config: {} };
  }
  const marker = routes[0];
  if (
    scoped
      ? routes.length !== 1 ||
        marker === undefined ||
        !("value" in marker) ||
        (context.revision.harness.id !== "codex" &&
          !(
            context.revision.harness.id === "openclaw" &&
            context.revision.executionAdmission.version === 8 &&
            context.revision.executionAdmission.mode === "standalone"
          )) ||
        context.revision.harness.mode !== "dedicated"
      : routes.length !== 0
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "Workspace inspection requires the protected Codex Compute route.",
    );
  }
  if (projected.length !== 1 || projected[0]!.name !== WORKSPACE_NODE_SETUP_ENVIRONMENT) {
    const unsupported = projected.find((entry) => entry.name !== WORKSPACE_NODE_SETUP_ENVIRONMENT);
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
      `OpenShell cannot receive secretKeyRef environment ${unsupported?.name ?? "unknown"}.`,
    );
  }
  const reference = projected[0]!.valueFrom.secretKeyRef;
  const secret = await kubernetes(context).read({
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      namespace: namespaceName(context.namespace),
      name: nonempty(reference.name, "Workspace node setup Secret name"),
    },
  });
  let setupEnvelope: WorkspaceNodeSetupEnvelope;
  try {
    setupEnvelope = validateWorkspaceNodeSetupSecret(secret, {
      namespace: namespaceName(context.namespace),
      namespaceId: context.revision.namespaceId,
      agentId: context.revision.agentId,
      key: reference.key,
    });
  } catch (error) {
    if (error instanceof WorkspaceNodeSetupValidationError) {
      throw new OpenShellSandboxConfigurationFailure(error.message);
    }
    throw error;
  }
  const endpoint = new URL(setupEnvelope.url);
  const inspected =
    marker && "value" in marker
      ? inspectedWorkspaceNodeRoute(
          marker.value,
          setupEnvelope,
          workspaceNodePathFor(context.revision.namespaceId, context.revision.agentId),
        )
      : undefined;
  // TODO(openshell-workspace-node-proof-binding): Return the bootstrap token to
  // OpenShell credential storage after OpenClaw can sign a stable public binding
  // instead of the token value that OpenShell rewrites on the WebSocket.
  return Object.freeze({
    credentials: Object.freeze({}),
    credentialExpirationTimes: Object.freeze({}),
    config: Object.freeze({ [WORKSPACE_NODE_SETUP_CONFIG]: JSON.stringify(setupEnvelope) }),
    binding: Object.freeze({
      host: endpoint.hostname,
      port:
        endpoint.port === "" ? (endpoint.protocol === "wss:" ? 443 : 80) : Number(endpoint.port),
      path: endpoint.pathname === "" ? "/" : endpoint.pathname,
      tls: endpoint.protocol === "wss:",
      ...(inspected && {
        inspected: true as const,
        ...(context.revision.harness.id === "openclaw" && { nativeWorker: true as const }),
      }),
    }),
  });
}

/** Format a domain-separated hash as an RFC 9562 version-8 UUID. */
function gatewayRequestUuid(input: string): string {
  const hex = sha256Hex(input, 32);
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/** Attempt 0 is the revision UUID; later attempts are stable RFC 9562 version-8 UUIDs. */
function createRequestIds(revisionId: string): readonly string[] {
  const uuid = revisionUuid(revisionId);
  return Array.from({ length: MAX_CREATE_REQUEST_IDS }, (_, attempt) => {
    if (attempt === 0) {
      return uuid;
    }
    return gatewayRequestUuid(`openclaw.dev/openshell-create-sandbox/v1\0${uuid}\0${attempt}`);
  });
}

function validateHarnessServiceUrl(value: unknown): void {
  if (!isNonEmptyString(value)) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell Harness service URL must be a nonempty string.",
      "OPENSHELL_HARNESS_SERVICE_INVALID",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell returned an invalid Harness service URL.",
      "OPENSHELL_HARNESS_SERVICE_INVALID",
    );
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== "/" ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell Harness service URL must be an HTTP origin without credentials, query, or fragment.",
      "OPENSHELL_HARNESS_SERVICE_INVALID",
    );
  }
}

function harnessWebSocketUrl(value: unknown): string {
  validateHarnessServiceUrl(value);
  const endpoint = new URL(value as string);
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  return endpoint.toString();
}

function namespaceName(namespace: Readonly<Namespace>): string {
  return nonempty(namespace.name, "Kubernetes namespace name");
}

export function workspaceName(namespace: Readonly<Namespace>): string {
  return openShellWorkspaceName(namespace);
}

export function workspaceLabels(namespace: Readonly<Namespace>): Readonly<Record<string, string>> {
  return Object.freeze({
    [OPENSHELL_MANAGED_BY_LABEL]: OPENSHELL_MANAGED_BY,
    [OPENSHELL_NAMESPACE_ID_LABEL]: nonempty(namespace.id, "OCC Namespace ID"),
  });
}

export function verifyWorkspaceOwnership(
  workspace: OpenShellWorkspaceResponse,
  namespace: Readonly<Namespace>,
): void {
  const expectedName = workspaceName(namespace);
  const expectedLabels = workspaceLabels(namespace);
  if (
    workspace.name !== expectedName ||
    Object.entries(expectedLabels).some(([key, value]) => workspace.labels[key] !== value)
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      `Refusing OpenShell Workspace ${workspace.name} without exact OCC Namespace ownership.`,
    );
  }
}

export function verifyActiveWorkspace(
  workspace: OpenShellWorkspaceResponse,
  namespace: Readonly<Namespace>,
): void {
  verifyWorkspaceOwnership(workspace, namespace);
  if (workspace.phase !== "WORKSPACE_PHASE_ACTIVE" && workspace.phase !== 1) {
    throw new OpenShellSandboxConfigurationFailure(
      `OpenShell Workspace ${workspace.name} is not active.`,
    );
  }
}

function resourceNamespace(resource: KubernetesNamespacedResource): string | undefined {
  const namespace = asRecord(resource.metadata)?.namespace;
  return typeof namespace === "string" && namespace.trim().length > 0 ? namespace : undefined;
}

function resourceReference(resource: KubernetesNamespacedResource, namespace: string) {
  return {
    apiVersion: nonempty(resource.apiVersion, "Kubernetes resource apiVersion"),
    kind: nonempty(resource.kind, "Kubernetes resource kind"),
    metadata: {
      namespace,
      name: nonempty(asRecord(resource.metadata)?.name, "Kubernetes resource name"),
    },
  };
}

function withNamespace(
  resource: KubernetesNamespacedResource,
  context: SandboxNamespaceContext,
): KubernetesObject {
  const namespace = namespaceName(context.namespace);
  const current = resourceNamespace(resource);
  if (current !== undefined && current !== namespace) {
    throw new OpenShellSandboxConfigurationFailure(
      `OpenShell resource ${resource.kind}/${asRecord(resource.metadata)?.name} targets namespace ${current}, not ${namespace}.`,
    );
  }
  const metadata = asRecord(resource.metadata);
  const resourceLabels = asRecord(metadata?.labels);
  const resourceAnnotations = asRecord(metadata?.annotations);
  const namespaceId = context.namespace.id;
  if (
    (resourceLabels?.["openclaw.dev/namespace"] !== undefined &&
      resourceLabels["openclaw.dev/namespace"] !== namespaceId) ||
    (resourceAnnotations?.["openclaw.dev/namespace-id"] !== undefined &&
      resourceAnnotations["openclaw.dev/namespace-id"] !== namespaceId)
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell bootstrap resource belongs to another Namespace.",
    );
  }
  return {
    ...resource,
    apiVersion: nonempty(resource.apiVersion, "Kubernetes resource apiVersion"),
    kind: nonempty(resource.kind, "Kubernetes resource kind"),
    metadata: {
      ...metadata,
      name: nonempty(metadata?.name, "Kubernetes resource name"),
      namespace,
      labels: {
        ...resourceLabels,
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/namespace": namespaceId,
      },
      annotations: {
        ...resourceAnnotations,
        "openclaw.dev/namespace-id": namespaceId,
      },
    },
  };
}

function kubernetes(context: SandboxNamespaceContext): KubernetesObjectApi {
  if (!(context.kubernetes instanceof KubernetesObjectApi)) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell requires the Compute Driver's native Kubernetes object client.",
    );
  }
  return context.kubernetes;
}

function missingResource(error: unknown): boolean {
  const observed = asRecord(error);
  const response = asRecord(observed?.response);
  return [observed?.code, observed?.statusCode, response?.statusCode, response?.status].includes(
    404,
  );
}

async function applyResources(
  context: SandboxNamespaceContext,
  resources: readonly KubernetesNamespacedResource[] | undefined,
): Promise<void> {
  for (const resource of resources ?? []) {
    await kubernetes(context).patch(
      networkPolicyToSdk(withNamespace(resource, context)),
      undefined,
      undefined,
      "openclaw-enterprise-sandbox",
      false,
      PatchStrategy.ServerSideApply,
    );
  }
}

async function applyOperatorNamespaceLabels(
  context: SandboxNamespaceContext,
  desired: Readonly<Record<string, string>> | undefined,
): Promise<void> {
  if (desired === undefined) {
    return;
  }
  const name = namespaceName(context.namespace);
  const existing = await kubernetes(context).read({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name },
  });
  if (existing === undefined) {
    throw new OpenShellSandboxConfigurationFailure(
      `OpenShell operator Namespace ${name} is unavailable.`,
    );
  }
  const current = asRecord(existing.metadata?.labels) ?? {};
  for (const [key, value] of Object.entries(desired)) {
    if (current[key] !== undefined && current[key] !== value) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell operator Namespace label ${key} is owned with another value.`,
      );
    }
  }
  await kubernetes(context).patch(
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: { name, labels: { ...desired } },
    },
    undefined,
    undefined,
    "openclaw-enterprise-sandbox",
    false,
    PatchStrategy.ServerSideApply,
  );
}

function labelSelector(selector: Readonly<Record<string, string>>): string {
  return Object.entries(selector)
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

function podReady(pod: ConfigurationRecord): boolean {
  const status = asRecord(pod.status);
  const conditions = Array.isArray(status?.conditions) ? status.conditions : [];
  return conditions.some((condition) => {
    const value = asRecord(condition);
    return value?.type === "Ready" && value.status === "True";
  });
}

async function waitForGatewayReadiness(
  context: SandboxNamespaceContext,
  readiness: NonNullable<OpenShellSandboxDriverOptions["gateway"]["readiness"]>,
): Promise<void> {
  const namespace = namespaceName(context.namespace);
  const deadline = Date.now() + readiness.timeoutMs;
  const pollIntervalMs = readiness.pollIntervalMs ?? 1_000;
  let unavailable = "OpenShell gateway Service is unavailable.";
  for (;;) {
    let service: KubernetesObject | undefined;
    try {
      service = await kubernetes(context).read({
        apiVersion: "v1",
        kind: "Service",
        metadata: { namespace, name: readiness.serviceName },
      });
    } catch (error) {
      if (!missingResource(error)) {
        throw error;
      }
    }
    if (service !== undefined) {
      const pods = await kubernetes(context).list(
        "v1",
        "Pod",
        namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        labelSelector(readiness.podSelector),
      );
      if (pods.items.some((pod) => podReady(pod as ConfigurationRecord))) {
        return;
      }
      unavailable = "OpenShell gateway Pod is not ready.";
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new SandboxNamespacePendingError(unavailable);
    }
    // Check once more at the deadline rather than a whole poll interval past it.
    await delay(Math.min(pollIntervalMs, remaining), undefined, { signal: context.signal });
  }
}

function workspaceVolumeName(claimName: string): string {
  return `workspace-${sha256Hex(claimName, 12)}`;
}

interface OpenShellWorkspaceLink {
  readonly path: string;
  readonly target: string;
}

function relocatedWorkspaceMountPath(mount: {
  readonly claimName: string;
  readonly subPath: string;
  readonly mountPath: string;
}): string {
  return `${OPENSHELL_WORKSPACE_MOUNTS}/${sha256Hex(
    JSON.stringify([mount.claimName, mount.subPath, mount.mountPath]),
    16,
  )}`;
}

export function sandboxCommand(
  command: readonly string[],
  links: readonly OpenShellWorkspaceLink[],
  native: boolean,
  loginMode: HarnessWorkloadRequirements["loginMode"],
  workspaceSetup: HarnessWorkloadRequirements["workspaceSetup"],
  repositoryPolicy = false,
  inspectedWorkspace?: true,
): readonly string[] {
  const loaderIndex = RUNTIME_WRAPPER_COMMAND.length;
  const loader = nodeProgramArguments("")[0]!;
  if (
    command.length <= loaderIndex + 1 ||
    !RUNTIME_WRAPPER_COMMAND.every((part, index) => command[index] === part) ||
    command[loaderIndex] !== loader
  ) {
    throw new SandboxRevisionUnsupportedError(
      "SANDBOX_HARNESS_UNSUPPORTED",
      "OpenShell requires the bounded Node Harness runtime command.",
    );
  }
  const bootstrap = `{\nconst fs = require("node:fs");\nconst path = require("node:path");\nfor (const [link, target] of ${JSON.stringify(
    links.map(({ path, target }) => [path, target]),
  )}) {\n  fs.mkdirSync(path.dirname(link), { recursive: true });\n  try {\n    const existing = fs.lstatSync(link);\n    if (!existing.isSymbolicLink() || fs.readlinkSync(link) !== target) {\n      throw new Error("OpenShell workspace link conflicts with existing runtime state: " + link);\n    }\n  } catch (error) {\n    if (error?.code !== "ENOENT") {\n      throw error;\n    }\n    fs.symlinkSync(target, link);\n  }\n}\n}\n`;
  const prelude = `${bootstrap}${inspectedWorkspace ? inspectedWorkspaceNodeTrustPrelude : ""}${native ? 'process.env.TMPDIR = require("node:path").join(process.env.HOME, "tmp");\n' : ""}${workspaceSetup === undefined ? "" : WORKSPACE_SETUP_WAIT}${loginMode === "chatgptAuthTokens" ? OPENSHELL_CHATGPT_AUTH_BOOTSTRAP : ""}`;
  const composed = [
    ...command.slice(0, loaderIndex),
    prelude + loader,
    ...command.slice(loaderIndex + 1),
  ];
  // Preserve the immutable command of existing Sandboxes. Large repository
  // policy launches use Brotli to fit the Workspace trust prelude.
  return Buffer.byteLength(JSON.stringify(composed)) <= 65_536
    ? composed
    : [
        ...command.slice(0, loaderIndex),
        ...prependNodeProgramArguments(prelude, command.slice(loaderIndex), repositoryPolicy),
      ];
}

// OpenShell can report its Sandbox ready before the Harness starts. The Driver
// then sends setup privately over ExecSandbox stdin; the normal Harness verifier
// checks the exact marker identity before any Agent code executes.
const WORKSPACE_SETUP_WAIT = String.raw`{
  const fs = require("node:fs");
  const path = require("node:path");
  const workspace = process.env.OPENCLAW_WORKSPACE_DIR;
  if (!workspace || !path.isAbsolute(workspace)) throw new Error("WORKSPACE_SETUP_FAILED");
  const deadline = Date.now() + 300000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  while (!fs.existsSync(path.join(workspace, ".oce-workspace-setup.json"))) {
    if (Date.now() >= deadline) throw new Error("WORKSPACE_SETUP_FAILED");
    Atomics.wait(sleeper, 0, 0, 100);
  }
}
`;

// Remote execution can outlive a lost RPC response. Keep the lock across the
// initializer process so a retry cannot race its writes; kernel locks also release
// after a crash. Private document bytes travel only through stdin, never argv.
// Preserve bounded initializer statuses without confusing native setup with lock/runner failures.
const WORKSPACE_SETUP_EXEC = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
let lock;
let failureExitStatus = 1;
try {
  const workspace = process.env.OPENCLAW_WORKSPACE_DIR;
  if (!workspace || !path.isAbsolute(workspace)) throw new Error();
  lock = fs.openSync(path.join(workspace, ".oce-workspace-setup.lock"),
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  const stat = fs.fstatSync(lock);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error();
  // A duplicate can arrive while the original initializer still owns the lock.
  // Share the existing 270-second budget across both stages of this 300-second RPC.
  const budgetMs = 270000;
  const deadline = performance.now() + budgetMs;
  // Let flock time out on its own if its parent dies while waiting.
  const acquired = spawnSync("/usr/bin/flock", ["--exclusive", "--timeout", String(budgetMs / 1000), "3"],
    { stdio: ["ignore", "ignore", "ignore", lock], timeout: budgetMs });
  if (acquired.error || acquired.status !== 0) throw new Error();
  const remainingMs = Math.floor(deadline - performance.now());
  if (remainingMs <= 0) throw new Error();
  // Only verify an existing marker if a fresh initializer can no longer receive
  // its full budget. Otherwise a nested writer could outlive this lock holder.
  const args = ["-e", ${JSON.stringify(WORKSPACE_SETUP_RUNTIME_WITH_VERIFY_EXISTING)}];
  if (remainingMs < 250000) args.push("verify-existing");
  const result = spawnSync(process.execPath, args, {
    input: fs.readFileSync(0),
    env: { ...process.env, OPENCLAW_WORKSPACE_SETUP_PATH: undefined },
    stdio: ["pipe", "ignore", "ignore", lock], timeout: Math.min(250000, remainingMs),
  });
  if (!result.error && [${WORKSPACE_SETUP_REFUSED_EXIT_STATUS},
      ${WORKSPACE_SETUP_NATIVE_FAILED_EXIT_STATUS}, ${WORKSPACE_SETUP_NATIVE_TIMEOUT_EXIT_STATUS}].includes(result.status)) {
    failureExitStatus = result.status;
  }
  if (result.error || result.status !== 0) throw new Error();
} catch {
  process.exitCode = failureExitStatus;
} finally {
  if (lock !== undefined) fs.closeSync(lock);
}
`;

// The supervisor supplies the identity-bound placeholder only when it launches the
// workload. Keep that identity in the JWT alias so rotation preserves the binding
// and withdrawal still revokes it. Account claims come from the trusted attachment.
// Codex reads CODEX_ACCESS_TOKEN for this account. Verify the key inside its placeholder
// against the attached Provider, which can use a Source-specific key.
// Use OpenShell's documented alias format; the supervisor replaces the entire JWT
// with the credential. Its claims provide local metadata, not injection authority.
// Withdrawal omits the credential on restart. Let the Harness hold that failure
// through its authenticated status endpoint instead of exiting before its loader.
const OPENSHELL_CHATGPT_AUTH_BOOTSTRAP = String.raw`{
  const account = JSON.parse(process.env.OCE_CODEX_CHATGPT_ACCOUNT ?? "null");
  if (!account || typeof account.accountId !== "string" || !account.accountId ||
      typeof account.planType !== "string" || !account.planType) {
    throw new Error("Codex OAuth account metadata is unavailable.");
  }
  const placeholder = process.env.CODEX_ACCESS_TOKEN;
  const binding = typeof placeholder === "string"
    ? /^openshell:resolve:env:(s[0-9a-f]{64}_([A-Z][A-Z0-9_]*))$/.exec(placeholder)
    : null;
  if (placeholder !== undefined && (!binding || binding[2] !== (account.runtimeEnvironment ?? "CODEX_ACCESS_TOKEN"))) {
    throw new Error("Codex OAuth requires an OpenShell refresh-managed credential binding.");
  }
  if (binding !== null) {
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = {
      email: account.email,
      "https://api.openai.com/auth": {
        chatgpt_account_id: account.accountId,
        chatgpt_plan_type: account.planType,
        chatgpt_user_id: account.userId,
        chatgpt_account_user_id: account.accountUserId,
        chatgpt_account_is_fedramp: account.isFedramp ?? false,
      },
    };
    process.env.CODEX_ACCESS_TOKEN = encode({ alg: "none", typ: "JWT" }) + "." +
      encode(claims) + ".OPENSHELL-RESOLVE-ENV-" + binding[1];
  }
}
`;

function workspaceVolumeMounts(
  requirements: HarnessWorkloadRequirements,
  dataMount: { readonly name: string; readonly mount_path: string; readonly sub_path: string },
  revisionId: string,
) {
  const volumes = new Map<string, { readonly claimName: string; readOnly: boolean }>();
  const links: OpenShellWorkspaceLink[] = [];
  const environmentPaths = new Set(
    requirements.environment.flatMap((entry) => ("value" in entry ? [entry.value] : [])),
  );
  const workspaceMountPaths = new Map<string, string>();
  const runtimePaths: string[] = [];
  const mounts = requirements.workspaceMounts.map((mount) => {
    validateWorkspaceMount(mount);
    const name = workspaceVolumeName(mount.claimName);
    const existing = volumes.get(name);
    if (existing === undefined) {
      volumes.set(name, { claimName: mount.claimName, readOnly: mount.readOnly });
    } else if (!mount.readOnly) {
      volumes.set(name, { ...existing, readOnly: false });
    }
    const homeMount = mount.mountPath.match(/^\/home\/node\/(.+)$/u);
    const isDataMount = name === dataMount.name && mount.subPath === dataMount.sub_path;
    const mountPath = isDataMount
      ? dataMount.mount_path
      : homeMount === null
        ? mount.mountPath
        : relocatedWorkspaceMountPath(mount);
    if (homeMount !== null) {
      const runtimePath = `${OPENSHELL_HOME}/${homeMount[1]}`;
      runtimePaths.push(runtimePath);
      if (environmentPaths.has(mount.mountPath)) {
        // OpenShell's user namespace presents the volume root as root-owned.
        // Point chmod-sensitive application state at a process-created child,
        // while retaining the admitted PVC subpath as its durable parent.
        workspaceMountPaths.set(
          mount.mountPath,
          `${mountPath}/${OPENSHELL_WORKSPACE_STATE_DIRECTORY}`,
        );
      } else {
        links.push({ path: runtimePath, target: mountPath });
      }
    }
    return {
      name,
      mount_path: mountPath,
      sub_path: mount.subPath,
      read_only: mount.readOnly,
    };
  });
  mounts.unshift({
    name: dataMount.name,
    mount_path: OPENSHELL_RUNTIME_ROOT,
    sub_path: `openshell-runtime-${sha256Hex(revisionId, 16)}`,
    read_only: false,
  });
  const distinctRuntimePaths = new Set(runtimePaths);
  if (
    distinctRuntimePaths.size !== runtimePaths.length ||
    runtimePaths.some((path) =>
      runtimePaths.some((candidate) => candidate !== path && candidate.startsWith(`${path}/`)),
    )
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell workspace mounts must not overlap beneath the runtime home.",
    );
  }
  return {
    volumes: Array.from(volumes.values(), (volume) => ({
      name: workspaceVolumeName(volume.claimName),
      persistent_volume_claim: {
        claim_name: volume.claimName,
        read_only: volume.readOnly,
      },
    })),
    mounts,
    links,
    workspaceMountPaths,
  };
}

function workspacePreparationLabels(revision: Readonly<AgentRevision>): Record<string, string> {
  return {
    "app.kubernetes.io/managed-by": "openclaw-enterprise",
    "openclaw.dev/namespace": revision.namespaceId,
    "openclaw.dev/agent": revision.agentId,
    "openclaw.dev/revision": revision.id,
    "openclaw.dev/workload-role": "workspace-preparation",
  };
}

async function cleanupNativeWorkspace(
  context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  sandbox: SandboxResourceRef,
  expectedUid?: string,
): Promise<void> {
  const api = kubernetes(context);
  const labels = workspacePreparationLabels(context.revision);
  const resource = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: `${sandbox.resourceName}-workspace`, namespace: sandbox.namespaceName },
  };
  const readOwned = async () => {
    context.signal.throwIfAborted();
    let existing: V1Deployment;
    try {
      existing = await api.read<V1Deployment>(resource);
    } catch (error) {
      if (missingResource(error)) {
        return undefined;
      }
      throw error;
    }
    context.signal.throwIfAborted();
    if (
      existing.metadata?.name !== resource.metadata.name ||
      existing.metadata.namespace !== resource.metadata.namespace ||
      Object.entries(labels).some(([key, value]) => existing.metadata?.labels?.[key] !== value)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to delete a foreign workspace preparation Deployment.",
      );
    }
    const uid = nonempty(existing.metadata.uid, "Workspace preparation Deployment UID");
    if (expectedUid !== undefined && uid !== expectedUid) {
      throw new OpenShellSandboxConfigurationFailure("Workspace preparation Deployment changed.");
    }
    return uid;
  };
  const deadline = Date.now() + 120_000;
  const owned = await readOwned();
  if (owned !== undefined) {
    expectedUid = owned;
    context.signal.throwIfAborted();
    try {
      await api.delete(resource, undefined, undefined, undefined, undefined, "Foreground", {
        preconditions: { uid: owned },
      });
    } catch (error) {
      // Another cleanup may already have removed this exact Deployment.
      if (!missingResource(error)) {
        throw error;
      }
    }
  }
  for (;;) {
    const remaining = await readOwned();
    const pods = await api.list(
      "v1",
      "Pod",
      sandbox.namespaceName,
      undefined,
      undefined,
      undefined,
      undefined,
      labelSelector(labels),
    );
    context.signal.throwIfAborted();
    // A missing Deployment is not enough: orphaned or terminating Pods can still
    // write the PVC. Never delete Pods directly or accept a same-name replacement.
    if (remaining === undefined && pods.items.length === 0) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new OpenShellSandboxConfigurationFailure("Workspace preparation did not stop.");
    }
    await delay(1_000, undefined, { signal: context.signal });
  }
}

/** The ServiceAccounts operator mode applies; native workspace preparation runs as at most one. */
function sandboxServiceAccounts(
  options: OpenShellSandboxDriverOptions,
): readonly KubernetesNamespacedResource[] {
  return (options.gateway.operatorWorkspaceResources ?? []).filter(
    (resource) => resource.kind === "ServiceAccount",
  );
}

// The Deployment controller copies a Pod create refusal onto the Deployment. A full Pod quota
// refuses every retry, so waiting for the deadline would only delay the same answer. The
// condition can outlive the refusal, so the named quota is read again and must be full now.
async function preparationPodQuotaFull(
  api: KubernetesObjectApi,
  deployment: V1Deployment,
  namespaceName: string,
  signal: AbortSignal,
): Promise<boolean> {
  for (const item of deployment.status?.conditions ?? []) {
    const condition = asRecord(item);
    if (
      condition?.type !== "ReplicaFailure" ||
      condition.status !== "True" ||
      condition.reason !== "FailedCreate"
    ) {
      continue;
    }
    const quotaName = podQuotaRefusal(condition.message);
    if (quotaName === undefined) {
      continue;
    }
    try {
      const quota = await api.read({
        apiVersion: "v1",
        kind: "ResourceQuota",
        metadata: { name: quotaName, namespace: namespaceName },
      });
      if (podQuotaFull(quota)) {
        return true;
      }
    } catch {
      // An unreadable or forbidden quota proves nothing: keep waiting until the deadline.
      signal.throwIfAborted();
    }
  }
  return false;
}

// TODO(openshell-private-subpath-preparation): Remove if OpenShell adds support for preparing private subpaths
// and OCE adopts that support.
// Use existing Deployment permissions; never grant OCC direct Pod creation for this.
async function prepareNativeWorkspace(
  context: SandboxHarnessContext,
  options: OpenShellSandboxDriverOptions,
  sandbox: SandboxResourceRef,
): Promise<void> {
  if (options.kubernetes.userNamespaces !== false) {
    throw new OpenShellSandboxConfigurationFailure(
      "Temporary native workspace preparation requires userNamespaces: false.",
    );
  }
  const api = kubernetes(context);
  const namespace = await api.read({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: sandbox.namespaceName },
  });
  // Match the pinned OpenShell driver's namespace-derived runtime identity.
  const annotations = namespace.metadata?.annotations ?? {};
  const rangeStart = (value: string | undefined) => {
    if (value === undefined) {
      return undefined;
    }
    const first = value.split(",")[0]!.split("/")[0]!;
    if (!/^\d+$/u.test(first) || !Number.isSafeInteger(Number(first))) {
      throw new OpenShellSandboxConfigurationFailure("Invalid namespace runtime identity range.");
    }
    return Number(first);
  };
  const uid = rangeStart(annotations["openshift.io/sa.scc.uid-range"]) ?? 10001;
  const gid = uid;
  if (uid < 1 || gid < 1) {
    throw new OpenShellSandboxConfigurationFailure("Workspace preparation requires non-root IDs.");
  }
  const accounts = sandboxServiceAccounts(options);
  if (accounts.length > 1) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell workspace requires one Sandbox ServiceAccount.",
    );
  }
  const data = sandboxDataMount(options, context.requirements);
  const workspace = workspaceVolumeMounts(context.requirements, data, context.revision.id);
  const claims = [
    ...new Set(workspace.mounts.filter((mount) => !mount.read_only).map((mount) => mount.name)),
  ];
  const paths = workspace.mounts
    .filter((mount) => !mount.read_only)
    .map((mount) => `/workspace-preparation/${mount.name}/${mount.sub_path}`);
  const scratchPaths = context.requirements.workspaceMounts
    .filter(
      (mount) => !mount.readOnly && posix.normalize(mount.mountPath) === SCRATCH_WORKSPACE_PATH,
    )
    .map(
      (mount) => `/workspace-preparation/${workspaceVolumeName(mount.claimName)}/${mount.subPath}`,
    );
  const managedPaths = paths.filter((path) => !scratchPaths.includes(path));
  const name = `${sandbox.resourceName}-workspace`;
  const labels = workspacePreparationLabels(context.revision);
  const program = `{
    const fs = require("node:fs");
    for (const path of ${JSON.stringify(paths)}) {
      let current = "";
      for (const component of path.split("/").filter(Boolean)) {
        current += "/" + component;
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error("Preparation refuses non-directory ancestors.");
      }
    }
  }
  ${harnessWorkspacePreparationScript(managedPaths)}
  {
    const fs = require("node:fs");
    // Scratch is operator-owned: create only its private child, and never migrate
    // sibling directories or repair existing ownership and permissions.
    for (const path of ${JSON.stringify(scratchPaths)}) {
      const created = fs.mkdirSync(path, { recursive: true, mode: 0o700 });
      // Clear inherited setgid only on the directory this invocation created.
      if (created !== undefined) {
        fs.chmodSync(path, 0o700);
      }
    }
    for (const path of ${JSON.stringify(paths)}) {
      const stat = fs.lstatSync(path);
      const saved = require("node:path").join(require("node:path").dirname(path),
        "." + require("node:path").basename(path) + ".kubelet-created");
      if (stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 ||
          (${JSON.stringify(managedPaths)}.includes(path) &&
            fs.lstatSync(saved, { throwIfNoEntry: false }))) {
        throw new Error("Private workspace preparation did not complete.");
      }
    }
    // As PID 1, acknowledge termination after the synchronous writes finish.
    // Otherwise Kubernetes must wait for the grace period and force-kill us.
    process.on("SIGTERM", () => process.exit(0));
    fs.writeFileSync("/preparation-status/ready", "ready");
    setInterval(() => {}, 1000);
  }`;
  const podSpec = {
    restartPolicy: "Always",
    automountServiceAccountToken: false,
    serviceAccountName: nonempty(
      context.requirements.workloadIdentity?.serviceAccountName ??
        asRecord(accounts[0]?.metadata)?.name ??
        "openshell-sandbox",
      "OpenShell Sandbox ServiceAccount",
    ),
    securityContext: {
      runAsUser: uid,
      runAsGroup: gid,
      runAsNonRoot: true,
      fsGroup: gid,
      fsGroupChangePolicy: "OnRootMismatch",
      seccompProfile: { type: "RuntimeDefault" },
    },
    containers: [
      {
        name: "prepare",
        image: context.requirements.image,
        command: ["node", "-e", program],
        readinessProbe: {
          exec: {
            command: ["node", "-e", 'require("node:fs").accessSync("/preparation-status/ready")'],
          },
          initialDelaySeconds: 1,
          periodSeconds: 1,
        },
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ["ALL"] },
        },
        resources: {
          requests: { cpu: "10m", memory: "64Mi" },
          limits: { cpu: "500m", memory: "256Mi" },
        },
        volumeMounts: [
          ...claims.map((claim) => ({ name: claim, mountPath: `/workspace-preparation/${claim}` })),
          { name: "preparation-status", mountPath: "/preparation-status" },
        ],
      },
    ],
    volumes: [
      ...workspace.volumes
        .filter((volume) => claims.includes(volume.name))
        .map((volume) => ({
          name: volume.name,
          persistentVolumeClaim: { claimName: volume.persistent_volume_claim.claim_name },
        })),
      { name: "preparation-status", emptyDir: { sizeLimit: "1Mi" } },
    ],
  };
  const resource = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name, namespace: sandbox.namespaceName, labels },
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: labels },
      template: { metadata: { labels }, spec: podSpec },
    },
  };
  let existing: V1Deployment | undefined;
  try {
    existing = await api.read<V1Deployment>(resource);
  } catch (error) {
    if (!missingResource(error)) {
      throw error;
    }
  }
  if (existing === undefined) {
    existing = await api.create<V1Deployment>(resource);
  } else {
    // Kubernetes reads contain SDK model instances and unset optional fields.
    // Compare their JSON content without weakening the ownership or spec checks.
    const observed = asRecord(JSON.parse(JSON.stringify(existing.spec?.template?.spec ?? {})));
    const expected = asRecord(podSpec)!;
    const observedContainer = asRecord((observed?.containers as unknown[])?.[0]);
    const expectedContainer = asRecord((expected.containers as unknown[])[0]);
    const observedSecurity = asRecord(observed?.securityContext);
    if (
      Object.entries(labels).some(([key, value]) => existing!.metadata?.labels?.[key] !== value) ||
      existing.spec?.replicas !== 1 ||
      existing.spec.strategy?.type !== "Recreate" ||
      !isDeepStrictEqual(existing.spec.selector.matchLabels, labels) ||
      !isDeepStrictEqual(existing.spec.template.metadata?.labels, labels) ||
      observed?.initContainers !== undefined ||
      (observed?.containers as unknown[])?.length !== 1 ||
      observedContainer?.image !== expectedContainer?.image ||
      observedContainer?.env !== undefined ||
      observedContainer?.envFrom !== undefined ||
      !isDeepStrictEqual(
        asRecord(observedContainer?.readinessProbe)?.exec,
        asRecord(expectedContainer?.readinessProbe)?.exec,
      ) ||
      !isDeepStrictEqual(observedContainer?.securityContext, expectedContainer?.securityContext) ||
      !isDeepStrictEqual(observedContainer?.volumeMounts, expectedContainer?.volumeMounts) ||
      observed?.serviceAccountName !== expected.serviceAccountName ||
      observed?.automountServiceAccountToken !== false ||
      !isDeepStrictEqual(observedSecurity, expected.securityContext) ||
      !isDeepStrictEqual(
        asRecord((observed?.containers as unknown[])?.[0])?.command,
        asRecord((expected.containers as unknown[])[0])?.command,
      ) ||
      !isDeepStrictEqual(observed?.volumes, expected.volumes)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing a foreign workspace preparation Deployment.",
      );
    }
  }
  const preparationUid = nonempty(existing.metadata?.uid, "Workspace preparation Deployment UID");
  const deadline = Date.now() + 120_000;
  let preparationFailure: unknown;
  try {
    for (;;) {
      if (
        existing.status?.availableReplicas === 1 &&
        existing.status.observedGeneration === existing.metadata?.generation
      ) {
        break;
      }
      // Compute reports this as the revision's NAMESPACE_POD_QUOTA_EXCEEDED wait.
      if (await preparationPodQuotaFull(api, existing, sandbox.namespaceName, context.signal)) {
        throw new SandboxPodQuotaExceededError(
          `Native workspace preparation ${name} cannot create a Pod: the Namespace Pod quota is full.`,
        );
      }
      if (Date.now() >= deadline) {
        throw new OpenShellSandboxConfigurationFailure(
          `Native workspace preparation ${name} did not complete.`,
        );
      }
      await delay(1_000, undefined, { signal: context.signal });
      existing = await api.read<V1Deployment>(resource);
    }
  } catch (error) {
    preparationFailure = error;
  }
  await cleanupNativeWorkspace(context, sandbox, preparationUid);
  if (preparationFailure !== undefined) {
    throw preparationFailure;
  }
}

function sandboxDataMount(
  options: OpenShellSandboxDriverOptions,
  requirements: HarnessWorkloadRequirements,
) {
  const mount = options.kubernetes.sandboxDataMount;
  validateSandboxDataMount(mount);
  const candidates = requirements.workspaceMounts.filter(
    (candidate) =>
      candidate.subPath === mount.subPath &&
      (mount.claimName === undefined || candidate.claimName === mount.claimName),
  );
  const approvedClaimNames = Array.from(
    new Set(candidates.map((candidate) => candidate.claimName)),
  );
  if (approvedClaimNames.length !== 1) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount must exactly match one approved Harness workspace mount.",
    );
  }
  const claimName = approvedClaimNames[0]!;
  const scratch = requirements.workspaceMounts.find(
    (candidate) => posix.normalize(candidate.mountPath) === SCRATCH_WORKSPACE_PATH,
  );
  if (scratch !== undefined) {
    const dataPath = posix.resolve(mount.mountPath);
    if (
      claimName === scratch.claimName ||
      !dataPath.startsWith("/sandbox/") ||
      dataPath === SCRATCH_WORKSPACE_PATH ||
      dataPath.startsWith(`${SCRATCH_WORKSPACE_PATH}/`) ||
      SCRATCH_WORKSPACE_PATH.startsWith(`${dataPath}/`)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell sandboxDataMount must preserve durable storage separately from the scratch claim and path.",
      );
    }
  }
  const approvedMount = candidates.find((candidate) => candidate.claimName === claimName)!;
  if (approvedMount.readOnly && !mount.readOnly) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount must not weaken an approved read-only workspace mount.",
    );
  }
  if (!mount.mountPath.startsWith("/sandbox/")) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount must mount an approved PVC subpath under /sandbox.",
    );
  }
  if (!requirements.workspaceMounts.some((candidate) => candidate.claimName === claimName)) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell sandboxDataMount must reuse an approved workspace PVC.",
    );
  }
  return {
    name: workspaceVolumeName(claimName),
    mount_path: mount.mountPath,
    sub_path: mount.subPath,
    read_only: mount.readOnly,
  };
}

const FILESYSTEM_PATH_RULE =
  "Use an absolute path that is not the filesystem root and has no .. segment.";

/**
 * The gateway's filesystem path rule (`validate_filesystem_paths`), narrowed to exact
 * non-root paths: startup and Sandbox provisioning both apply it.
 */
function isFilesystemPolicyPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.startsWith("/") &&
    !/^\/+$/u.test(path) &&
    !path.includes("\0") &&
    !path.split("/").includes("..")
  );
}

function validateFilesystemPolicyPath(path: string, description: string): string {
  if (!isFilesystemPolicyPath(path)) {
    throw new OpenShellSandboxConfigurationFailure(
      `${description} must be an exact non-root absolute path.`,
    );
  }
  return path;
}

// OpenShell's `is_valid_sandbox_identity`: its own user name, or a numeric ID that is not
// root and not the u32 sentinel.
const MAX_SANDBOX_IDENTITY = 4_294_967_294;

function isSandboxIdentity(value: unknown): boolean {
  if (value === "sandbox") {
    return true;
  }
  if (typeof value !== "string" || !/^\+?[0-9]+$/u.test(value)) {
    return false;
  }
  const id = Number(value);
  return id >= 1 && id <= MAX_SANDBOX_IDENTITY;
}

function agentResourceOverride(
  options: OpenShellSandboxDriverOptions,
  revision: Readonly<AgentRevision>,
): OpenShellAgentResourceOverride | undefined {
  return options.kubernetes.agentResourceOverrides?.find(
    (entry) => entry.namespaceId === revision.namespaceId && entry.agentId === revision.agentId,
  );
}

function agentResourceMaps(
  options: OpenShellSandboxDriverOptions,
  override?: OpenShellAgentResourceOverride,
): { requests: ConfigurationRecord; limits: ConfigurationRecord } {
  const defaults = options.kubernetes.agentResources;
  return {
    requests: { ...asRecord(defaults?.requests), ...override?.requests },
    limits: { ...asRecord(defaults?.limits), ...override?.limits },
  };
}

function validateAgentResources(
  agentResources: ReturnType<typeof agentResourceMaps>,
  path: string,
  details: ErrorDetail[],
): void {
  const quantitiesValid = { requests: true, limits: true };
  for (const section of ["requests", "limits"] as const) {
    if (
      Object.values(agentResources[section]).some(
        (quantity) => typeof quantity !== "string" || !isNonNegativeResourceQuantity(quantity),
      )
    ) {
      quantitiesValid[section] = false;
      details.push({
        path: `${path}/${section}`,
        code: "INVALID_VALUE",
        message:
          "Each value must be a quoted, non-negative Kubernetes quantity, such as 500m or 1Gi.",
      });
    }
  }
  if (quantitiesValid.requests && quantitiesValid.limits) {
    for (const [resource, request] of Object.entries(agentResources.requests)) {
      const limit = agentResources.limits[resource];
      if (
        typeof request === "string" &&
        typeof limit === "string" &&
        (compareResourceQuantities(request, limit) ?? 0) > 0
      ) {
        details.push({
          path: `${path}/requests`,
          code: "INVALID_RANGE",
          message: `The ${resource} request (${request}) cannot exceed its limit (${limit}).`,
        });
      }
    }
  }
}

/**
 * Settings the gateway refuses only in CreateSandbox, which a dedicated deploy reaches after
 * its predecessors have stopped, so startup refuses them first (findings 2331, 2332).
 */
function validatePolicySettings(options: OpenShellSandboxDriverOptions): void {
  const details: ErrorDetail[] = [];
  for (const field of ["runAsUser", "runAsGroup"] as const) {
    if (!isSandboxIdentity(options.policy.process[field])) {
      details.push({
        path: `/policy/process/${field}`,
        code: "INVALID_VALUE",
        message: `Use sandbox or a numeric ID from 1 to ${MAX_SANDBOX_IDENTITY}; OpenShell refuses other identities.`,
      });
    }
  }
  const filesystem = options.policy.filesystem;
  for (const field of ["readOnly", "readWrite"] as const) {
    filesystem?.[field]?.forEach((path, index) => {
      if (!isFilesystemPolicyPath(path)) {
        details.push({
          path: `/policy/filesystem/${field}/${index}`,
          code: "INVALID_VALUE",
          message: FILESYSTEM_PATH_RULE,
        });
      }
    });
  }
  const dataMount = options.kubernetes.sandboxDataMount;
  const writable = dataMount.readOnly
    ? (filesystem?.readWrite?.indexOf(dataMount.mountPath) ?? -1)
    : -1;
  if (writable !== -1) {
    details.push({
      path: `/policy/filesystem/readWrite/${writable}`,
      code: "INVALID_VALUE",
      message: "The Sandbox data mount is read-only; remove it from readWrite.",
    });
  }
  // The API server refuses the Sandbox Pod otherwise, after a deploy stopped its predecessors.
  // Startup reports problems under each map's own path, so messages name the resource.
  const resourceErrors = details.length;
  validateAgentResources(agentResourceMaps(options), "/kubernetes/agentResources", details);
  const validDefaults = resourceErrors === details.length;
  const scopes = new Set<string>();
  for (const [index, override] of (options.kubernetes.agentResourceOverrides ?? []).entries()) {
    const path = `/kubernetes/agentResourceOverrides/${index}`;
    const scope = JSON.stringify([override.namespaceId, override.agentId]);
    if (scopes.has(scope)) {
      details.push({
        path,
        code: "INVALID_VALUE",
        message: "An Agent can have only one resource override.",
      });
    }
    scopes.add(scope);
    if (validDefaults) {
      validateAgentResources(agentResourceMaps(options, override), path, details);
    }
  }
  const policies: readonly OpenShellNetworkPolicyRule[] = Array.isArray(
    options.policy.networkPolicies,
  )
    ? options.policy.networkPolicies
    : [];
  policies.forEach((policy, index) => {
    const endpoints: readonly OpenShellNetworkEndpoint[] = Array.isArray(policy?.endpoints)
      ? policy.endpoints
      : [];
    endpoints.forEach((endpoint, at) => {
      const message = endpointProtocolProblem(endpoint);
      if (message !== undefined) {
        details.push({
          path: `/policy/networkPolicies/${index}/endpoints/${at}/protocol`,
          code: "INVALID_VALUE",
          message,
        });
      }
    });
  });
  const [first, ...rest] = details;
  if (first !== undefined) {
    throw new ConfigurationValidationError([first, ...rest]);
  }
}

// The pinned Gateway refuses these at CreateSandbox (validate_l7_endpoint_semantics and the
// sandbox policy checks). Its L7 protocols need an access preset or rules; this configuration has
// no rules, so json-rpc and mcp cannot be expressed. The Gateway reads protocol names in any letter
// case, but some of its checks compare lowercase names, so OCE sends them lowercase.
const ACCESS_PRESET_PROTOCOLS = new Set(["rest", "websocket", "graphql", "sql"]);

function endpointProtocolProblem(endpoint: OpenShellNetworkEndpoint): string | undefined {
  const protocol = endpoint.protocol;
  if (protocol === undefined || protocol === "") {
    return undefined;
  }
  const normalized = typeof protocol === "string" ? protocol.toLowerCase() : "";
  if (normalized === "tcp") {
    return endpoint.access === undefined && endpoint.enforcement === undefined
      ? undefined
      : "Protocol tcp takes neither an access preset nor enforcement; remove them, or use an L7 protocol.";
  }
  if (ACCESS_PRESET_PROTOCOLS.has(normalized)) {
    if (endpoint.access === undefined) {
      return `Protocol ${normalized} needs an access preset (read_only, read_write or full).`;
    }
    return normalized === "sql" && endpoint.enforcement === "enforce"
      ? "Protocol sql supports enforcement audit only, since OpenShell cannot fully parse SQL."
      : undefined;
  }
  return "Use tcp, rest, websocket, graphql or sql, or omit protocol; OpenShell needs rules for json-rpc and mcp, which this setting cannot express.";
}

function filesystemPolicy(
  options: OpenShellSandboxDriverOptions,
  dataMount: { readonly mount_path: string; readonly read_only: boolean },
  workspaceMounts: readonly {
    readonly mount_path: string;
    readonly read_only: boolean;
  }[],
) {
  const configured = options.policy.filesystem;
  const readOnly = new Set(
    (
      configured?.readOnly ?? (configured === undefined ? OPENSHELL_DEFAULT_READ_ONLY_PATHS : [])
    ).map((path) =>
      validateFilesystemPolicyPath(path, "OpenShell configured read-only filesystem path"),
    ),
  );
  const readWrite = new Set(
    (
      configured?.readWrite ?? (configured === undefined ? OPENSHELL_DEFAULT_READ_WRITE_PATHS : [])
    ).map((path) =>
      validateFilesystemPolicyPath(path, "OpenShell configured read-write filesystem path"),
    ),
  );

  const addMountPolicy = (path: string, readOnlyMount: boolean) => {
    const normalized = validateFilesystemPolicyPath(path, "Harness workspace mount path");
    if (readOnlyMount) {
      if (readWrite.has(normalized)) {
        throw new OpenShellSandboxConfigurationFailure(
          `OpenShell filesystem policy must not grant read-write access to read-only mount ${normalized}.`,
        );
      }
      readOnly.add(normalized);
      return;
    }
    readOnly.delete(normalized);
    readWrite.add(normalized);
  };

  for (const mount of workspaceMounts) {
    addMountPolicy(mount.mount_path, mount.read_only);
  }
  addMountPolicy(dataMount.mount_path, dataMount.read_only);
  addMountPolicy(OPENSHELL_RUNTIME_ROOT, false);
  addMountPolicy(OPENSHELL_TEMPORARY, false);

  return {
    include_workdir: configured?.includeWorkdir ?? true,
    read_only: [...readOnly],
    read_write: [...readWrite],
  };
}

function networkPolicies(options: OpenShellSandboxDriverOptions) {
  return Object.fromEntries(
    options.policy.networkPolicies.map((policy) => [
      nonempty(policy.name, "OpenShell network policy name"),
      {
        name: policy.name,
        binaries: networkPolicyBinaries(policy),
        endpoints: policy.endpoints.map((endpoint) => {
          const description = `OpenShell network policy ${policy.name}`;
          const tls = optionalEnumValue(endpoint.tls, NETWORK_TLS_MODES, `${description} TLS mode`);
          const enforcement = optionalEnumValue(
            endpoint.enforcement,
            NETWORK_ENFORCEMENT_MODES,
            `${description} enforcement mode`,
          );
          const access = optionalEnumValue(
            endpoint.access,
            NETWORK_ACCESS_PRESETS,
            `${description} access preset`,
          );
          return {
            host: nonempty(endpoint.host, `${description} host`),
            ports: endpoint.ports.map((value) => port(value, `${description} port`)),
            ...(endpoint.protocol === undefined
              ? {}
              : { protocol: endpoint.protocol.toLowerCase() }),
            ...(tls === undefined ? {} : { tls }),
            ...(enforcement === undefined ? {} : { enforcement }),
            ...(access === undefined ? {} : { access }),
          };
        }),
      },
    ]),
  );
}

function networkPolicyBinaries(policy: OpenShellNetworkPolicyRule) {
  if (!Array.isArray(policy.binaries) || policy.binaries.length === 0) {
    throw new OpenShellSandboxConfigurationFailure(
      `OpenShell network policy ${policy.name} requires at least one binary path.`,
    );
  }
  return policy.binaries.map((binary) => ({
    path: nonempty(binary.path, `OpenShell network policy ${policy.name} binary path`),
  }));
}

function gitRouteOverlapMessage({ name, host, ipAddress }: OpenShellGitPolicyOverlap): string {
  const rule = host === "" ? name : `${name} (${host})`;
  return ipAddress
    ? `OpenShell Git reaches GitHub only through its middleware route, and an IP address may lead there, so an Agent with a repository binding cannot allow one: remove ${rule}.`
    : `OpenShell Git reaches github.com and its subdomains only through its middleware route, so an Agent with a repository binding cannot also allow them: remove ${rule}.`;
}

function assertNoRepositoryEnrollment(
  context: SandboxHarnessContext,
  runtime?: OpenShellGitRuntime,
): void {
  const { requirements, revision } = context;
  if (
    (revision.repositoryCredentials !== undefined &&
      runtime === undefined &&
      !isNativeStagedRepositoryRevision(revision)) ||
    "repositorySession" in requirements ||
    requirements.environment.some(({ name }) => name === "OPENCLAW_REPOSITORY_ENROLLMENT")
  ) {
    throw new SandboxRepositoryRecipientUnverifiedError();
  }
}

function sandboxSpec(
  options: OpenShellSandboxDriverOptions,
  revision: Readonly<AgentRevision>,
  requirements: HarnessWorkloadRequirements,
  runtimeProvider?: string,
  providerEnvironment: ReadonlySet<string> = new Set(),
  workspaceNodeBinding?: WorkspaceNodeBinding,
  egressPolicy?: Readonly<Record<string, unknown>>,
  plugin?: ReturnType<typeof openShellPluginPolicy>,
  mcpPolicies: ReturnType<typeof openShellManagedMcpPolicies> = [],
) {
  const dataMount = sandboxDataMount(options, requirements);
  const workspace = workspaceVolumeMounts(requirements, dataMount, revision.id);
  const volumeMounts = workspace.mounts;
  const override = agentResourceOverride(options, revision);
  const resources = agentResourceMaps(options, override);
  const driverConfig = {
    containers: {
      agent: {
        volume_mounts: volumeMounts,
      },
    },
    volumes: workspace.volumes,
  };
  return sandboxLaunchSpec(
    options,
    revision,
    requirements,
    {
      workspacePath: dataMount.mount_path,
      workspaceMountPaths: workspace.workspaceMountPaths,
      resources: {
        requests: { ...resources.requests, "ephemeral-storage": "256Mi" },
        limits: { ...resources.limits, "ephemeral-storage": "1Gi" },
      },
      driverConfig,
      filesystem: filesystemPolicy(options, dataMount, volumeMounts),
      command: sandboxCommand(
        requirements.command,
        workspace.links,
        revision.harness.id === "openclaw",
        requirements.loginMode,
        requirements.workspaceSetup,
        revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined,
        workspaceNodeBinding?.inspected,
      ),
    },
    runtimeProvider,
    providerEnvironment,
    workspaceNodeBinding,
    egressPolicy,
    plugin,
    mcpPolicies,
  );
}

interface OpenShellHarnessLayout {
  readonly harnessHome?: string;
  readonly templateLabels?: Readonly<Record<string, string>>;
  readonly workspacePath: string;
  readonly workspaceMountPaths?: ReadonlyMap<string, string>;
  readonly environment?: Readonly<Record<string, string>>;
  readonly resources: Readonly<Record<string, unknown>>;
  readonly driverConfig?: Readonly<Record<string, unknown>>;
  readonly filesystem: ReturnType<typeof filesystemPolicy>;
  readonly command: readonly string[];
}

function sandboxLaunchSpec(
  options: OpenShellSandboxDriverOptions,
  revision: Readonly<AgentRevision>,
  requirements: HarnessWorkloadRequirements,
  layout: OpenShellHarnessLayout,
  runtimeProvider?: string,
  providerEnvironment: ReadonlySet<string> = new Set(),
  workspaceNodeBinding?: WorkspaceNodeBinding,
  egressPolicy?: Readonly<Record<string, unknown>>,
  plugin?: ReturnType<typeof openShellPluginPolicy>,
  mcpPolicies: ReturnType<typeof openShellManagedMcpPolicies> = [],
) {
  const defaults = revision.sandboxPolicy?.defaults ?? networkPolicies(options);
  const additions = openShellAgentNetworkRules(revision.sandboxPolicy?.additions ?? []);
  if (plugin) {
    assertPluginNetworkInspection(defaults, plugin.hosts);
    assertPluginNetworkInspection(additions, plugin.hosts);
    if (Object.hasOwn(defaults, "oce-google-requests")) {
      throw new OpenShellSandboxConfigurationFailure(
        "The Google plugin network rule name is reserved.",
      );
    }
  }
  for (const { install } of mcpPolicies) {
    assertNoManagedMcpRouteOverlap(defaults, install);
    assertNoManagedMcpRouteOverlap(additions, install);
  }
  return {
    log_level: options.logLevel ?? "info",
    environment: {
      ...environment(
        requirements,
        providerEnvironment,
        layout.workspacePath,
        layout.workspaceMountPaths,
        layout.harnessHome,
      ),
      ...layout.environment,
      ...(plugin && { [managedCredentialEnvironment]: plugin.environment }),
    },
    template: {
      image: requirements.image,
      labels: { ...(layout.templateLabels ?? requirements.labels) },
      resources: { fields: toProtobufStruct(layout.resources) },
      ...(layout.driverConfig === undefined
        ? {}
        : { driver_config: { fields: toProtobufStruct({ kubernetes: layout.driverConfig }) } }),
      ...(options.kubernetes.userNamespaces === undefined
        ? {}
        : { user_namespaces: options.kubernetes.userNamespaces }),
    },
    policy: {
      version: 1,
      filesystem: layout.filesystem,
      landlock: { compatibility: "hard_requirement" },
      process: {
        run_as_user: options.policy.process.runAsUser,
        run_as_group: options.policy.process.runAsGroup,
      },
      // Never both: openShellPluginPolicy refuses a managed plugin with repository credentials,
      // proxy wiring or an egress plan, so these two maps never meet.
      ...(egressPolicy && { network_middlewares: egressPolicy.network_middlewares }),
      ...(plugin && { network_middlewares: plugin.middlewares }),
      network_policies: {
        // A protected execution keeps the exact policy and model attachment verified before provisioning.
        ...(egressPolicy ? asRecord(egressPolicy.network_policies) : defaults),
        ...(egressPolicy ? {} : additions),
        ...plugin?.networks,
        ...Object.fromEntries(mcpPolicies.map(({ network }) => [network.name, network])),
        ...(runtimeProvider === undefined || workspaceNodeBinding === undefined
          ? {}
          : workspaceNodeNetworkPolicy(workspaceNodeBinding)),
      },
    },
    providers: sandboxProviders(options, requirements, runtimeProvider),
    command: layout.command,
    restart_policy: SANDBOX_RESTART_POLICY,
  };
}

/** Compile the frozen aggregate policy into exact, default-deny HTTP routes. */
function stagedAttachedBindings(
  revision: Readonly<AgentRevision>,
  sandbox: OpenShellSandboxResponse,
  nativeSourceOwner = false,
): { readonly activeBindingRefs: ReadonlySet<string>; readonly modelsAttached: boolean } {
  const bindings = revision.credentialDeployment?.bindings;
  const providers = sandbox.spec?.providers;
  if (
    !bindings ||
    !Array.isArray(providers) ||
    providers.some((provider) => typeof provider !== "string") ||
    new Set(providers).size !== providers.length
  ) {
    credentialPolicyFailure();
  }
  const attached = new Set(providers);
  const activeBindingRefs = new Set(
    bindings
      .filter((binding) => attached.has(openShellBindingProviderName(binding, nativeSourceOwner)))
      .map(({ bindingRef }) => bindingRef),
  );
  return {
    activeBindingRefs,
    modelsAttached: bindings.every(
      (binding) => binding.consumer.kind !== "model" || activeBindingRefs.has(binding.bindingRef),
    ),
  };
}

function validateOptions(options: OpenShellSandboxDriverOptions): void {
  configurationObject(options, "OpenShell configuration");
  configurationObject(options.gateway, "OpenShell gateway configuration");
  configurationObject(options.kubernetes, "OpenShell Kubernetes configuration");
  configurationObject(options.kubernetes.serviceAccount, "OpenShell ServiceAccount configuration");
  configurationObject(options.policy, "OpenShell policy configuration");
  configurationObject(options.policy.process, "OpenShell process policy");
  if (
    options.startupDelayMs !== undefined &&
    (!Number.isSafeInteger(options.startupDelayMs) ||
      options.startupDelayMs < 1 ||
      options.startupDelayMs > MAX_SANDBOX_STARTUP_DELAY_MS)
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      `OpenShell startupDelayMs must be a positive safe integer no greater than ${MAX_SANDBOX_STARTUP_DELAY_MS}.`,
    );
  }
  if (
    options.integrationMode !== undefined &&
    options.integrationMode !== "service" &&
    options.integrationMode !== "legacy"
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell integrationMode must be service or legacy.",
    );
  }
  for (const key of Object.keys(options.gateway)) {
    if (
      ![
        "managedPluginMiddleware",
        "operatorNamespaceLabels",
        "readiness",
        "operatorWorkspaceResources",
        "namespaceGatewayResources",
        "networkPolicyResources",
      ].includes(key)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell gateway option ${key} belongs to the openshell Backend or is unsupported.`,
      );
    }
  }
  if (options.gateway.managedPluginMiddleware !== undefined) {
    const endpoint = URL.parse(options.gateway.managedPluginMiddleware);
    if (
      !endpoint ||
      endpoint.protocol !== "https:" ||
      endpoint.username ||
      endpoint.password ||
      endpoint.pathname !== "/" ||
      endpoint.search ||
      endpoint.hash
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell managedPluginMiddleware must be the HTTPS origin of the registered OCE plugin request guard.",
      );
    }
  }
  if (options.gateway.operatorNamespaceLabels !== undefined) {
    labels(options.gateway.operatorNamespaceLabels, "OpenShell operator Namespace labels");
    if (Object.keys(options.gateway.operatorNamespaceLabels).length === 0) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell operator Namespace labels must not be empty.",
      );
    }
  }
  if (options.gateway.readiness !== undefined) {
    nonempty(options.gateway.readiness.serviceName, "OpenShell gateway Service name");
    labels(options.gateway.readiness.podSelector, "OpenShell gateway Pod selector");
    if (
      !Number.isSafeInteger(options.gateway.readiness.timeoutMs) ||
      options.gateway.readiness.timeoutMs < 1
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell gateway readiness timeout must be a positive safe integer.",
      );
    }
    const pollIntervalMs = options.gateway.readiness.pollIntervalMs;
    if (
      pollIntervalMs !== undefined &&
      (!Number.isSafeInteger(pollIntervalMs) ||
        pollIntervalMs < 1 ||
        pollIntervalMs > MAX_TIMER_DELAY_MS)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell gateway readiness poll interval must be a positive safe integer no greater than ${MAX_TIMER_DELAY_MS}.`,
      );
    }
  }
  options.gateway.networkPolicyResources?.forEach((resource, index) => {
    validateKubernetesResource(resource, `gateway.networkPolicyResources[${index}]`);
    refuseIngressAlias(resource, `/gateway/networkPolicyResources/${index}`);
    refuseUnsentFields(resource, "networkPolicyResources", index);
  });
  if (options.gateway.namespaceGatewayResources !== undefined) {
    validateNamespaceGatewayResources(options.gateway.namespaceGatewayResources);
    if (options.gateway.readiness === undefined || options.integrationMode === "service") {
      throw new SandboxNamespaceRefusedError(
        "Namespace gateway setup requires readiness settings and legacy integration mode.",
      );
    }
  }
  options.gateway.operatorWorkspaceResources?.forEach((resource, index) => {
    validateOperatorWorkspaceResource(resource, `gateway.operatorWorkspaceResources[${index}]`);
    refuseIngressAlias(resource, `/gateway/operatorWorkspaceResources/${index}`);
    refuseUnsentFields(resource, "operatorWorkspaceResources", index);
  });
  if (options.kubernetes.serviceAccount.mode !== "gatewayConfigured") {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell serviceAccount mode must be gatewayConfigured.",
    );
  }
  configurationObject(options.kubernetes.sandboxDataMount, "OpenShell sandbox data mount");
  validateSandboxDataMount(options.kubernetes.sandboxDataMount);
  if (
    options.policy.landlockCompatibility !== undefined &&
    options.policy.landlockCompatibility !== "hard_requirement"
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell policy.landlockCompatibility must be hard_requirement or omitted; best_effort is not supported.",
    );
  }
  validatePolicySettings(options);
  if (
    !Array.isArray(options.policy.networkPolicies) ||
    options.policy.networkPolicies.length === 0
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell requires at least one sandbox network policy.",
    );
  }
  const networkPolicyNames = new Set<string>();
  for (const [index, policy] of options.policy.networkPolicies.entries()) {
    const name = nonempty(policy.name, "OpenShell network policy name");
    if (name === "workspace-node-enrollment") {
      throw new ConfigurationValidationError([
        {
          path: `/policy/networkPolicies/${index}/name`,
          code: "INVALID_VALUE",
          message: "This policy name is reserved for platform networking.",
        },
      ]);
    }
    if (networkPolicyNames.has(name)) {
      throw new ConfigurationValidationError([
        {
          path: `/policy/networkPolicies/${index}/name`,
          code: "INVALID_VALUE",
          message: "Network policy names must be unique.",
        },
      ]);
    }
    networkPolicyNames.add(name);
  }
  networkPolicies(options);
  if (
    options.providers !== undefined &&
    (!Array.isArray(options.providers) ||
      options.providers.some(
        (provider) => !isNonEmptyString(provider) || isOpenShellProviderName(provider),
      ))
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell static providers must be nonempty names outside the OCC credential-source namespace.",
    );
  }
  const prefix = nonempty(
    options.sandboxNamePrefix ?? DEFAULT_SANDBOX_NAME_PREFIX,
    "Sandbox name prefix",
  );
  if (prefix.length > OPENSHELL_MAX_SANDBOX_NAME_LENGTH - 17) {
    throw new OpenShellSandboxConfigurationFailure(
      "Sandbox name prefix is too long for OpenShell's 19-character limit.",
    );
  }
}

const agentResourceQuantitySchema = {
  type: "object",
  additionalProperties: false,
  properties: { cpu: { type: "string" }, memory: { type: "string" } },
} as const;

export const configurationSchema = Object.freeze({
  type: "object",
  required: ["gateway", "kubernetes", "policy"],
  additionalProperties: false,
  properties: {
    integrationMode: { type: "string", enum: ["service", "legacy"], default: "legacy" },
    gateway: {
      type: "object",
      additionalProperties: false,
      properties: {
        managedPluginMiddleware: { type: "string", pattern: "^https://" },
        operatorNamespaceLabels: { type: "object", writeOnly: true },
        operatorWorkspaceResources: { type: "array", writeOnly: true },
        namespaceGatewayResources: { type: "array", writeOnly: true },
        networkPolicyResources: { type: "array", writeOnly: true },
        readiness: {
          type: "object",
          required: ["serviceName", "podSelector", "timeoutMs"],
          additionalProperties: false,
          properties: {
            serviceName: { type: "string" },
            podSelector: { type: "object", writeOnly: true },
            timeoutMs: { type: "integer", minimum: 1 },
            // A Node.js timer fires a longer delay after 1 ms.
            pollIntervalMs: { type: "integer", minimum: 1, maximum: MAX_TIMER_DELAY_MS },
          },
        },
      },
    },
    // Closed objects: an unknown key here is a typo the Driver would otherwise ignore.
    kubernetes: {
      type: "object",
      additionalProperties: false,
      properties: {
        serviceAccount: {
          type: "object",
          additionalProperties: false,
          properties: { mode: { const: "gatewayConfigured" } },
        },
        sandboxDataMount: {
          type: "object",
          additionalProperties: false,
          properties: {
            claimName: { type: "string" },
            subPath: { type: "string" },
            mountPath: { type: "string" },
            readOnly: { type: "boolean" },
          },
        },
        // The protobuf serializer sends a quoted "false" as true.
        userNamespaces: { type: "boolean" },
        // The Gateway refuses unknown keys at CreateSandbox and decodes these into string maps;
        // validatePolicySettings checks each quantity.
        agentResources: {
          type: "object",
          additionalProperties: false,
          properties: { requests: { type: "object" }, limits: { type: "object" } },
        },
        agentResourceOverrides: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["namespaceId", "agentId", "requests", "limits"],
            properties: {
              namespaceId: NamespaceId,
              agentId: AgentId,
              requests: agentResourceQuantitySchema,
              limits: agentResourceQuantitySchema,
            },
          },
        },
      },
    },
    policy: {
      type: "object",
      required: ["process", "networkPolicies"],
      additionalProperties: false,
      properties: {
        codexArtifactRuleNames: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        filesystem: {
          type: "object",
          additionalProperties: false,
          properties: {
            includeWorkdir: { type: "boolean" },
            readOnly: { type: "array", items: { type: "string" } },
            readWrite: { type: "array", items: { type: "string" } },
          },
        },
        landlockCompatibility: { const: "hard_requirement" },
        process: {
          type: "object",
          required: ["runAsUser", "runAsGroup"],
          additionalProperties: false,
          properties: { runAsUser: { type: "string" }, runAsGroup: { type: "string" } },
        },
        networkPolicies: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["name", "binaries", "endpoints"],
            properties: {
              name: { type: "string" },
              binaries: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["path"],
                  properties: { path: { type: "string" } },
                },
              },
              endpoints: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  required: ["host", "ports"],
                  properties: {
                    host: { type: "string", writeOnly: true },
                    // The Gateway refuses an endpoint without ports at CreateSandbox.
                    ports: { type: "array", minItems: 1, items: { type: "integer" } },
                    protocol: { type: "string" },
                    tls: { type: "string", enum: Object.keys(NETWORK_TLS_MODES) },
                    enforcement: { type: "string", enum: Object.keys(NETWORK_ENFORCEMENT_MODES) },
                    access: { type: "string", enum: Object.keys(NETWORK_ACCESS_PRESETS) },
                  },
                },
              },
            },
          },
        },
      },
    },
    sandboxNamePrefix: { type: "string" },
    startupDelayMs: { type: "integer", minimum: 1, maximum: MAX_SANDBOX_STARTUP_DELAY_MS },
    logLevel: { type: "string" },
    providers: { type: "array", items: { type: "string" } },
    egress: { type: "object", writeOnly: true },
  },
});

/**
 * Static operator providers plus every Credential Gateway attachment. An attachment this
 * Backend did not issue, or one that shadows a static provider, fails provisioning.
 */
function protectedEgressPolicy(
  options: OpenShellSandboxDriverOptions,
  requirements: HarnessWorkloadRequirements,
  revision: Readonly<AgentRevision>,
): Readonly<Record<string, unknown>> {
  const attachment = requirements.proxyWiring;
  const auth = attachment?.plan.harnessCredentialSource;
  const [model] = requirements.credentialAttachments;
  if (
    !attachment ||
    !options.egress ||
    (auth
      ? !attachment.plan.repositoryGit ||
        requirements.credentialAttachments.length !== 1 ||
        requirements.loginMode !== auth.loginMode ||
        model?.sourceId !== auth.sourceId ||
        model.ref !== openShellProviderName(auth.sourceId)
      : requirements.credentialAttachments.length !== 0) ||
    (options.providers?.length ?? 0) !== 0
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      "Protected egress requires its exact paired policy and only the admitted Harness credential attachment.",
    );
  }
  const expected = openShellEgressConfiguration(attachment.plan, options.egress, revision);
  if (!isDeepStrictEqual(attachment.configuration, expected)) {
    throw new OpenShellSandboxConfigurationFailure("Protected egress attachment was altered.");
  }
  return expected;
}

function sandboxProviders(
  options: OpenShellSandboxDriverOptions,
  requirements: HarnessWorkloadRequirements,
  runtimeProvider?: string,
): string[] {
  const providers = [...(options.providers ?? [])];
  for (const attachment of requirements.credentialAttachments) {
    if (!isOpenShellProviderName(attachment.ref) || providers.includes(attachment.ref)) {
      throw new OpenShellSandboxConfigurationFailure(
        "The Harness requires a credential attachment that this OpenShell Backend did not issue.",
      );
    }
    providers.push(attachment.ref);
  }
  if (runtimeProvider !== undefined) {
    if (providers.includes(runtimeProvider)) {
      throw new OpenShellSandboxConfigurationFailure(
        "The Harness runtime provider conflicts with another requested provider.",
      );
    }
    providers.push(runtimeProvider);
  }
  return providers;
}

function runtimeProviderName(revisionId: string): string {
  return `oce-runtime-${sha256Hex(revisionId, 16)}`;
}

function runtimeProviderLabels(
  namespace: Readonly<Namespace>,
  revision: Readonly<AgentRevision>,
): Readonly<Record<string, string>> {
  return Object.freeze({
    [OPENSHELL_MANAGED_BY_LABEL]: OPENSHELL_MANAGED_BY,
    [OPENSHELL_NAMESPACE_ID_LABEL]: namespace.id,
    [RUNTIME_PROVIDER_AGENT_LABEL]: revision.agentId,
    [RUNTIME_PROVIDER_REVISION_LABEL]: revision.id,
  });
}

function exactStringMap(
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
): boolean {
  const actualEntries = Object.entries(actual);
  return (
    actualEntries.length === Object.keys(expected).length &&
    actualEntries.every(([key, value]) => expected[key] === value)
  );
}

function exactStringMapWithReservedPrefix(
  actual: Readonly<Record<string, string>>,
  expected: Readonly<Record<string, string>>,
  reservedPrefix: string,
): boolean {
  return (
    Object.entries(expected).every(([key, value]) => actual[key] === value) &&
    Object.keys(actual).every(
      (key) => Object.hasOwn(expected, key) || key.startsWith(reservedPrefix),
    )
  );
}

const PROTOBUF_VALUE_KINDS = new Set([
  "nullValue",
  "numberValue",
  "stringValue",
  "boolValue",
  "structValue",
  "listValue",
]);

function canonicalProtobufValues(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalProtobufValues);
  }
  const record = asRecord(value);
  if (record === undefined) {
    return value;
  }
  const discriminator = record.kind;
  return Object.fromEntries(
    Object.entries(withoutSyntheticOneofs(record))
      .filter(
        ([key]) =>
          key !== "kind" ||
          typeof discriminator !== "string" ||
          !PROTOBUF_VALUE_KINDS.has(discriminator) ||
          !Object.hasOwn(record, discriminator),
      )
      .map(([key, entry]) => [key, canonicalProtobufValues(entry)]),
  );
}

/**
 * Decoding with `oneofs: true` adds a virtual `_field` property naming each set proto3
 * `optional` field, for example `_user_namespaces: "user_namespaces"`. A request never
 * carries those markers, so they are not Sandbox content.
 */
function withoutSyntheticOneofs(
  record: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(
      ([key, value]) => !(key.startsWith("_") && value === key.slice(1)),
    ),
  );
}

export function canonicalSandboxSpec(spec: Readonly<Record<string, unknown>> | undefined): unknown {
  const template = asRecord(spec?.template);
  if (spec === undefined || template === undefined) {
    return spec;
  }
  // The Gateway assigns this epoch. Git continuity verifies it against the supervisor receipt.
  const { provider_attachment_epoch: _epoch, restart_policy: restartPolicy, ...rest } = spec;
  return {
    ...withoutSyntheticOneofs(rest),
    ...(spec.policy === undefined ? {} : { policy: canonicalProtobufValues(spec.policy) }),
    ...(ADOPTABLE_RESTART_POLICIES.has(restartPolicy as string | number | undefined)
      ? {}
      : { restart_policy: restartPolicy }),
    template: {
      ...withoutSyntheticOneofs(template),
      resources: canonicalProtobufValues(template.resources),
      ...(template.driver_config === undefined
        ? {}
        : { driver_config: canonicalProtobufValues(template.driver_config) }),
    },
  };
}

export function verifyRuntimeProvider(
  provider: OpenShellProviderResponse,
  name: string,
  profileId: string,
  expectedLabels: Readonly<Record<string, string>>,
  expectedConfig?: Readonly<Record<string, string>>,
): void {
  if (
    provider.name !== name ||
    provider.type !== profileId ||
    !exactStringMap(provider.labels, expectedLabels) ||
    (expectedConfig !== undefined && !exactStringMap(provider.config, expectedConfig))
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      `Refusing OpenShell provider ${name} without exact AgentRevision ownership and content.`,
    );
  }
}

interface RuntimeProviderSetupEnvelope {
  readonly url: string;
  readonly bootstrapToken: string;
  readonly expiresAtMs: number;
  readonly tlsFingerprint?: string;
}

function runtimeProviderSetupEnvelope(
  value: string | undefined,
): RuntimeProviderSetupEnvelope | undefined {
  if (value === undefined) {
    return undefined;
  }
  let payload: ConfigurationRecord;
  try {
    payload = asRecord(JSON.parse(value)) ?? {};
  } catch {
    return undefined;
  }
  const allowed = new Set(["url", "bootstrapToken", "expiresAtMs", "tlsFingerprint"]);
  const tlsFingerprint = canonicalWorkspaceNodeTlsFingerprint(payload.tlsFingerprint);
  if (
    Object.keys(payload).some((key) => !allowed.has(key)) ||
    !isNonEmptyString(payload.url) ||
    !isNonEmptyString(payload.bootstrapToken) ||
    typeof payload.expiresAtMs !== "number" ||
    !Number.isSafeInteger(payload.expiresAtMs) ||
    (payload.tlsFingerprint !== undefined && tlsFingerprint === undefined)
  ) {
    return undefined;
  }
  return {
    url: payload.url,
    bootstrapToken: payload.bootstrapToken,
    expiresAtMs: payload.expiresAtMs,
    ...(tlsFingerprint === undefined ? {} : { tlsFingerprint }),
  };
}

export function runtimeProviderSetupUpdate(
  provider: OpenShellProviderResponse,
  name: string,
  profileId: string,
  expectedLabels: Readonly<Record<string, string>>,
  expectedConfig: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> | undefined {
  verifyRuntimeProvider(provider, name, profileId, expectedLabels);
  if (exactStringMap(provider.config, expectedConfig)) {
    return undefined;
  }
  const actualStaticConfig = { ...provider.config };
  const expectedStaticConfig = { ...expectedConfig };
  delete actualStaticConfig[WORKSPACE_NODE_SETUP_CONFIG];
  delete expectedStaticConfig[WORKSPACE_NODE_SETUP_CONFIG];
  const actualSetup = runtimeProviderSetupEnvelope(provider.config[WORKSPACE_NODE_SETUP_CONFIG]);
  const expectedSetup = runtimeProviderSetupEnvelope(expectedConfig[WORKSPACE_NODE_SETUP_CONFIG]);
  const now = Date.now();
  if (
    !exactStringMap(actualStaticConfig, expectedStaticConfig) ||
    actualSetup === undefined ||
    expectedSetup === undefined ||
    actualSetup.url !== expectedSetup.url ||
    actualSetup.tlsFingerprint !== expectedSetup.tlsFingerprint ||
    actualSetup.expiresAtMs > now ||
    expectedSetup.expiresAtMs <= now ||
    expectedSetup.expiresAtMs <= actualSetup.expiresAtMs
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      `Refusing OpenShell provider ${name} without exact AgentRevision ownership and content.`,
    );
  }
  return Object.freeze({
    [WORKSPACE_NODE_SETUP_CONFIG]: expectedConfig[WORKSPACE_NODE_SETUP_CONFIG]!,
  });
}

export function verifyExistingSandbox(
  existing: OpenShellSandboxResponse,
  request: OpenShellSandboxCreateRequest,
): void {
  if (
    existing.name !== request.name ||
    existing.workspace !== request.workspace ||
    !exactStringMap(existing.labels, request.labels) ||
    !exactStringMapWithReservedPrefix(
      existing.annotations,
      request.annotations,
      "internal.openshell.ai/",
    ) ||
    !isDeepStrictEqual(canonicalSandboxSpec(existing.spec), canonicalSandboxSpec(request.spec))
  ) {
    throw new OpenShellSandboxConfigurationFailure(
      `Refusing OpenShell Sandbox ${request.name} without exact AgentRevision ownership and content.`,
      "OPENSHELL_SANDBOX_OWNERSHIP_MISMATCH",
    );
  }
}

function checkStartupConfiguration(configuration: unknown): void {
  const options = asRecord(configuration);
  if (options === undefined) {
    throw new OpenShellSandboxConfigurationFailure("OpenShell configuration is required.");
  }
  validateOptions(options as unknown as OpenShellSandboxDriverOptions);
}

export function validateConfiguration(
  configuration: Readonly<OpenShellSandboxDriverOptions>,
): readonly ErrorDetail[] {
  try {
    checkStartupConfiguration(configuration);
    return [];
  } catch (error) {
    return error instanceof ConfigurationValidationError
      ? error.error.details
      : [
          {
            path: "",
            code: "INVALID_VALUE",
            message: "Configuration violates the Driver's constraints.",
          },
        ];
  }
}

export const configurationContributions = Object.freeze([SandboxNetworkPolicyConfiguration]);

export class OpenShellSandboxDriver implements SandboxDriver {
  static readonly configurationSchema = configurationSchema;

  readonly id: string;
  readonly capability = "sandbox" as const;
  readonly implementation: string;
  readonly facets = Object.freeze(["networking", "filesystem", "process"] as const);
  readonly supportsHarnessExecutionMode;
  // environment() sets HOME to this for every Sandbox it creates.
  readonly harnessHome: string = OPENSHELL_HOME;
  static readonly configurationContributions = configurationContributions;
  readonly networkPolicy = Object.freeze({ wildcards: true, portRanges: true, live: true });
  protected readonly options: OpenShellSandboxDriverOptions;
  private readonly runtimeAudit: OpenShellSandboxDriverSelection["runtimeAudit"];
  private readonly backend: Backend<OpenShellGateway>;
  private readonly operatorOwnedKubernetesResources: boolean;
  private readonly stagedRepositoryPolicy: boolean;
  protected readonly openShellGit: OpenShellGitRuntime | undefined;
  readonly repositoryAccess?: NonNullable<SandboxDriver["repositoryAccess"]>;

  protected get nativeSourceOwner(): boolean {
    return this.backend.drivers.token_service !== undefined;
  }

  static validateConfiguration(
    configuration: Readonly<OpenShellSandboxDriverOptions>,
  ): readonly ErrorDetail[] {
    return validateConfiguration(configuration);
  }

  constructor(options: OpenShellSandboxDriverOptions, selection: OpenShellSandboxDriverSelection) {
    this.runtimeAudit = selection.runtimeAudit;
    requireConfiguration(OpenShellSandboxDriver, options);
    this.id = nonempty(selection.id ?? "sandbox-openshell-local", "OpenShell Sandbox Driver ID");
    this.implementation = nonempty(
      selection.implementation ?? "openshell",
      "OpenShell Sandbox Driver implementation",
    );
    if (this.implementation !== "openshell") {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell Sandbox Driver implementation must be exactly openshell.",
      );
    }
    if (selection.backend.drivers.sandbox !== this.id) {
      throw new OpenShellSandboxConfigurationFailure(
        "The OpenShell Backend does not declare this Sandbox Driver as a member.",
      );
    }
    this.options = options;
    let reason: string | undefined;
    // Managed bootstrap prepares storage inside the Sandbox without the operator preparer.
    if (options.integrationMode !== "service") {
      if (options.kubernetes.userNamespaces !== false) {
        reason =
          "Dedicated OpenClaw needs kubernetes.userNamespaces: false in the OpenShell Sandbox Driver configuration. Select Codex, or ask an operator to set it.";
      } else if (sandboxServiceAccounts(options).length > 1) {
        reason =
          "Dedicated OpenClaw needs at most one ServiceAccount in gateway.operatorWorkspaceResources of the OpenShell Sandbox Driver configuration. Select Codex, or ask an operator to remove the others.";
      }
    }
    this.supportsHarnessExecutionMode = Object.freeze({
      openclaw: Object.freeze({
        embedded: Object.freeze({ supported: false }),
        dedicated: Object.freeze(
          reason === undefined
            ? { supported: true as const }
            : { supported: false as const, reason },
        ),
      }),
    });
    const git = selection.openShellGit;
    this.openShellGit = git;
    if (git) {
      this.repositoryAccess = openShellRepositoryAccess(git, (context) =>
        this.standingGitExecution(context),
      );
    }
    // Fail at startup, not at the first Agent deploy (finding 2131).
    const overlapping = this.openShellGit?.overlappingPolicy(options.policy.networkPolicies);
    if (overlapping?.ipAddress === true) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell Git reaches GitHub only through its middleware route, and an IP address may lead there; use a DNS name instead of ${overlapping.host} in sandbox network policy ${overlapping.name}.`,
      );
    }
    if (overlapping !== undefined) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell Git reaches github.com and its subdomains only through its middleware route; remove those hosts from sandbox network policy ${overlapping.name}.`,
      );
    }
    this.backend = selection.backend;
    this.operatorOwnedKubernetesResources = selection.operatorOwnedKubernetesResources === true;
    this.stagedRepositoryPolicy = selection.stagedRepositoryPolicy === true;
    if (
      this.operatorOwnedKubernetesResources &&
      options.gateway.namespaceGatewayResources !== undefined
    ) {
      throw new SandboxNamespaceRefusedError(
        "Operator-owned Kubernetes resources cannot select Namespace gateway creation.",
      );
    }
  }

  configureAgent(
    configuration: Readonly<OpenClawConfigurationDocument>,
    harness: Readonly<AgentRevision["harness"]>,
  ): OpenClawConfigurationDocument {
    if (harness.mode !== "dedicated") {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell SandboxDriver supports only dedicated Harness revisions.",
      );
    }
    if (harness.id !== "openclaw" && harness.id !== "codex") {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell SandboxDriver does not support the selected Harness runtime.",
      );
    }
    const support = this.supportsHarnessExecutionMode.openclaw.dedicated;
    if (harness.id === "openclaw" && !support.supported) {
      throw new ConfigurationHarnessError(support.reason);
    }
    const agents = optionalAgentConfiguration(
      configuration.agents,
      "OpenShell Agent configuration",
    );
    const defaults = optionalAgentConfiguration(agents.defaults, "OpenShell Agent defaults");
    const workspace = this.options.kubernetes.sandboxDataMount.mountPath;
    // Both Harnesses and private initialization use this mount. The main entry wins over
    // defaults in OpenClaw and the Gateway, so pin both before admission freezes the config.
    const configured = {
      ...configuration,
      agents: {
        ...agents,
        defaults: { ...defaults, workspace },
        ...(agents.entries === undefined
          ? {}
          : { entries: pinMainAgentWorkspace(agents.entries, workspace) }),
      },
    };
    if (harness.id === "openclaw") {
      return configured;
    }
    const plugins = optionalAgentConfiguration(
      configuration.plugins,
      "OpenShell Sandbox plugin configuration",
    );
    const entries = optionalAgentConfiguration(plugins.entries, "OpenShell Sandbox plugin entries");
    const codex = optionalAgentConfiguration(entries.codex, "OpenShell Sandbox Codex plugin entry");
    const codexConfig = optionalAgentConfiguration(
      codex.config,
      "OpenShell Sandbox Codex plugin config",
    );
    const appServer = optionalAgentConfiguration(
      codexConfig.appServer,
      "OpenShell Sandbox Codex app-server config",
    );
    // OpenShell's egress policy is the network boundary. An enabled Codex network proxy wins
    // over the full-access profile in the bridge and selects a restricted native profile, which
    // needs the nested namespaces OpenShell blocks, so shell turns fail. Drop it rather than
    // refuse it, like the sandbox pin: status reads rerun this hook on stored work.
    const { networkProxy: _networkProxy, ...openShellAppServer } = appServer;

    return {
      ...configured,
      plugins: {
        ...plugins,
        entries: {
          ...entries,
          codex: {
            ...codex,
            enabled: true,
            config: {
              ...codexConfig,
              appServer: {
                ...openShellAppServer,
                ...OPENSHELL_CODEX_APP_SERVER_POLICY,
              },
            },
          },
        },
      },
    };
  }

  validateWorkspaceSetup(
    harness: Readonly<AgentRevision["harness"]>,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void {
    if (harness.mode !== "dedicated" || (harness.id !== "codex" && harness.id !== "openclaw")) {
      throw new ConfigurationHarnessError(
        "OpenShell initial workspace files require a dedicated Codex or OpenClaw Harness.",
      );
    }
    requireWorkspaceSetupConfiguration(
      configuration,
      [this.options.kubernetes.sandboxDataMount.mountPath],
      (setting, requirement) =>
        new ConfigurationHarnessError(configurationSettingMessage(setting, requirement)),
    );
  }

  async ensureNamespace(context: SandboxNamespaceContext): Promise<void> {
    try {
      await this.ensureNamespaceWorkspace(context);
    } catch (error) {
      throw namespaceRefusal(error);
    }
  }

  private async ensureNamespaceWorkspace(context: SandboxNamespaceContext): Promise<void> {
    this.requireLegacyIntegration("ensure a Namespace");
    const namespace = namespaceName(context.namespace);
    if (this.options.gateway.namespaceGatewayResources !== undefined) {
      const placement = this.backend.client.placement(namespace);
      if (
        placement?.namespace !== namespace ||
        placement.service !== this.options.gateway.readiness?.serviceName
      ) {
        throw new SandboxNamespaceRefusedError(
          "Namespace gateway setup requires its own namespace-local Backend Service.",
        );
      }
    }
    if (this.operatorOwnedKubernetesResources) {
      const api = kubernetes(context);
      const observed = await api.read({
        apiVersion: "v1",
        kind: "Namespace",
        metadata: { name: namespace },
      });
      for (const [key, value] of Object.entries(
        this.options.gateway.operatorNamespaceLabels ?? {},
      )) {
        if (observed.metadata?.labels?.[key] !== value) {
          throw new OpenShellSandboxConfigurationFailure(
            "Operator Namespace labels do not match the OpenShell configuration.",
          );
        }
      }
      for (const resource of [
        ...(this.options.gateway.operatorWorkspaceResources ?? []),
        ...(this.options.gateway.networkPolicyResources ?? []),
      ]) {
        const expected = withNamespace(resource, context);
        const actual = await api.read(resourceReference(resource, namespace));
        const authorityFields = (value: KubernetesObject) =>
          Object.fromEntries(
            Object.entries(value).filter(
              ([key, field]) => key !== "metadata" && key !== "status" && field !== undefined,
            ),
          );
        const observedFields = authorityFields(actual);
        const expectedFields = authorityFields(expected);
        for (const [resource, fields] of [
          [actual, observedFields],
          [expected, expectedFields],
        ] as const) {
          if (isCoreNetworkPolicy(resource) && Object.hasOwn(fields, "spec")) {
            fields.spec = networkPolicySpecToJson(fields.spec as V1NetworkPolicySpec);
          }
        }
        if (
          // SDK models carry prototypes; compare their full JSON content with the wire manifest.
          !isDeepStrictEqual(JSON.parse(JSON.stringify(observedFields)), expectedFields) ||
          actual.metadata?.name !== expected.metadata?.name ||
          actual.metadata?.namespace !== namespace
        ) {
          throw new OpenShellSandboxConfigurationFailure(
            "Operator workspace resource does not match the OpenShell configuration.",
          );
        }
        for (const key of ["labels", "annotations"] as const) {
          for (const [name, value] of Object.entries(expected.metadata?.[key] ?? {})) {
            if (actual.metadata?.[key]?.[name] !== value) {
              throw new OpenShellSandboxConfigurationFailure(
                "Operator workspace resource ownership does not match.",
              );
            }
          }
        }
        if (
          actual.metadata?.deletionTimestamp ||
          (actual.kind === "ServiceAccount" &&
            Object.keys(actual.metadata?.annotations ?? {}).some(
              (key) =>
                !Object.hasOwn(expected.metadata?.annotations ?? {}, key) &&
                key !== "meta.helm.sh/release-name" &&
                key !== "meta.helm.sh/release-namespace",
            ))
        ) {
          throw new OpenShellSandboxConfigurationFailure(
            "Operator workspace resource is terminating or has unexpected credential configuration.",
          );
        }
      }
    } else {
      await applyOperatorNamespaceLabels(context, this.options.gateway.operatorNamespaceLabels);
      await applyResources(context, this.options.gateway.operatorWorkspaceResources);
      await applyResources(context, this.options.gateway.networkPolicyResources);
    }
    if (this.options.gateway.namespaceGatewayResources !== undefined) {
      await ensureNamespaceGatewayIdentity(
        context,
        `${this.options.gateway.readiness!.serviceName}-jwt-keys`,
      );
    }
    if (
      this.options.gateway.namespaceGatewayResources !== undefined &&
      !(await reconcileNamespaceGateway(context, this.options.gateway.namespaceGatewayResources))
    ) {
      throw new SandboxNamespacePendingError();
    }
    if (this.options.gateway.readiness !== undefined) {
      await waitForGatewayReadiness(context, this.options.gateway.readiness);
    }
    const client = this.gatewayClientForNamespace(namespace);
    await client.health(context.signal);
    const name = workspaceName(context.namespace);
    let workspace = await client.getWorkspace(name, context.signal);
    if (workspace === undefined) {
      try {
        workspace = await client.createWorkspace(
          name,
          workspaceLabels(context.namespace),
          context.signal,
        );
      } catch (error) {
        if (!(error instanceof OpenShellWorkspaceAlreadyExistsError)) {
          throw error;
        }
        workspace = await client.getWorkspace(name, context.signal);
        if (workspace === undefined) {
          throw new OpenShellSandboxConfigurationFailure(
            `OpenShell Workspace ${name} disappeared during creation.`,
          );
        }
      }
    }
    verifyActiveWorkspace(workspace, context.namespace);
  }

  async provisionHarness(context: SandboxHarnessContext): Promise<SandboxResourceRef> {
    return this.provisionSandboxHarness(context, false);
  }

  async provisionStagedHarness(
    context: SandboxHarnessContext,
  ): Promise<CredentialDeploymentTarget> {
    this.requireStagedRevision(context);
    const ref = await this.provisionSandboxHarness(context, true);
    const observed = await this.gatewayClientForNamespace(ref.namespaceName).getSandbox(
      { workspace: workspaceName(context.namespace), name: ref.resourceName },
      context.signal,
    );
    if (!observed?.id || observed.annotations["openclaw.dev/revision-id"] !== context.revision.id) {
      throw new OpenShellSandboxConfigurationFailure("The staged Sandbox target is unavailable.");
    }
    return {
      namespaceId: context.namespace.id,
      agentId: context.revision.agentId,
      revisionId: context.revision.id,
      sandboxId: observed.id,
    };
  }

  async prepareStagedHarness(
    context: SandboxHarnessContext,
    projections: readonly CredentialProjection[],
  ): Promise<void> {
    this.requireStagedRevision(context);
    const { client, sandbox } = await this.policyTarget(context);
    const { activeBindingRefs, modelsAttached } = stagedAttachedBindings(
      context.revision,
      sandbox,
      this.nativeSourceOwner,
    );
    const bindings = context.revision.credentialDeployment!.bindings.filter(({ bindingRef }) =>
      activeBindingRefs.has(bindingRef),
    );
    if (
      !modelsAttached ||
      projections.length !== bindings.length ||
      new Set(projections.map(({ bindingRef }) => bindingRef)).size !== projections.length ||
      projections.some((projection) => {
        const binding = bindings.find(({ bindingRef }) => bindingRef === projection.bindingRef);
        const auth = context.revision.harnessAuth;
        const accountRequired =
          binding?.consumer.kind === "model" &&
          auth.method === "credential_source" &&
          auth.tokenServiceInstanceId !== undefined &&
          auth.sourceType === "oauth2-refresh-token" &&
          binding.sourceRef.id === auth.sourceId;
        const account = projection.account;
        return (
          binding === undefined ||
          binding.projection.environment !== projection.environment ||
          !/^[A-Z][A-Z0-9_]*$/.test(projection.environment) ||
          (accountRequired
            ? projection.environment !== "CODEX_ACCESS_TOKEN" ||
              account === undefined ||
              !isNonEmptyString(account.accountId) ||
              !isNonEmptyString(account.planType) ||
              typeof account.isFedramp !== "boolean"
            : account !== undefined) ||
          (projection.placeholder.kind === "proxy" &&
            (!isNonEmptyString(projection.placeholder.value) || this.nativeSourceOwner))
        );
      })
    ) {
      throw new OpenShellSandboxConfigurationFailure("The staged Harness projections are invalid.");
    }
    const projectionEnvironments = new Set(projections.map(({ environment }) => environment));
    const preparedProjections = projections.map(
      ({ bindingRef, environment, placeholder, account }) => {
        const binding = bindings.find((candidate) => candidate.bindingRef === bindingRef)!;
        const runtimeEnvironment =
          this.nativeSourceOwner &&
          binding.consumer.kind !== "repository" &&
          placeholder.kind === "runtime"
            ? openShellSourceCredentialEnvironment(binding.sourceRef.id)
            : undefined;
        if (runtimeEnvironment !== undefined && projectionEnvironments.has(runtimeEnvironment)) {
          throw new OpenShellSandboxConfigurationFailure(
            "The staged Harness projection conflicts with native custody.",
          );
        }
        return {
          bindingRef,
          environment,
          placeholder,
          ...(account === undefined ? {} : { account }),
          ...(runtimeEnvironment === undefined ? {} : { runtimeEnvironment }),
          ...(runtimeEnvironment !== undefined && binding.consumer.kind === "plugin"
            ? { plugin: true }
            : {}),
          ...(binding.consumer.kind === "credential_source" ? { direct: true } : {}),
        };
      },
    );
    const ref = this.sandboxRef(context);
    if (!(await this.initializeWorkspace(context, ref, client))) {
      throw new ActivationPendingError(
        "CREDENTIAL_ACTIVATION_PENDING",
        "The staged Sandbox is not ready for initial workspace setup.",
      );
    }
    const exit = await client.execSandbox(
      {
        workspace: workspaceName(context.namespace),
        sandbox: ref.resourceName,
        command: ["/usr/local/bin/node", "-e", STAGED_HARNESS_PREPARE],
        environment: { HOME: this.harnessHome },
        stdin: JSON.stringify(preparedProjections),
        timeoutSeconds: 30,
      },
      context.signal,
    );
    if (exit !== 0) {
      throw new OpenShellSandboxConfigurationFailure("The staged Harness preparation failed.");
    }
  }

  async activateStagedHarness(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<void> {
    this.requireStagedRevision(context);
    const ref = this.sandboxRef(context);
    // TODO: ExecSandbox selects by name and can reach a same-name replacement. Remove when
    // OpenShell supports atomic Sandbox identity preconditions: https://github.com/ai-openshell/openshell/issues/5872
    const exit = await this.gatewayClientForNamespace(ref.namespaceName).execSandbox(
      {
        workspace: workspaceName(context.namespace),
        sandbox: ref.resourceName,
        command: ["/usr/local/bin/node", "-e", STAGED_HARNESS_ACTIVATE],
        environment: { HOME: this.harnessHome },
        stdin: "",
        timeoutSeconds: 30,
      },
      context.signal,
    );
    if (exit !== 0) {
      throw new OpenShellSandboxConfigurationFailure("The staged Harness activation failed.");
    }
  }

  private requireStagedRevision(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): void {
    if (
      context.namespace.id !== context.revision.namespaceId ||
      context.revision.sandboxDriverId !== this.id ||
      context.revision.executionAdmission.mode !== "standalone" ||
      context.revision.credentialDeployment === undefined ||
      context.revision.sandboxPolicy === undefined ||
      context.revision.harness.mode !== "dedicated"
    ) {
      throw new OpenShellSandboxConfigurationFailure("The staged Harness revision is invalid.");
    }
    if (this.nativeSourceOwner) {
      compileOpenShellCredentialPolicy(context.revision.credentialDeployment, undefined, true);
    }
  }

  private async provisionSandboxHarness(
    context: SandboxHarnessContext,
    staged: boolean,
  ): Promise<SandboxResourceRef> {
    assertNoRepositoryEnrollment(context, this.openShellGit);
    this.requireLegacyIntegration("provision a Harness");
    if (!isDeepStrictEqual(context.requirements.proxyWiring?.plan, context.revision.egressPlan)) {
      throw new OpenShellSandboxConfigurationFailure(
        "Protected egress attachment must match the admitted revision.",
      );
    }
    // Finding 2053: a protected Sandbox keeps only its protected egress policy. OCC admission
    // refuses Agent network policy additions for it; refuse any that reach here, never drop them.
    if (
      context.requirements.proxyWiring !== undefined &&
      (context.revision.sandboxPolicy?.additions.length ?? 0) > 0
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "Protected execution keeps only its protected egress policy; this revision carries Agent network policy additions.",
      );
    }
    const plan = context.revision.egressPlan;
    const repositoryPolicy = context.revision.sandboxPolicy?.repositoryNetworkPolicy;
    const nativeGit = context.revision.executionAdmission.version === 9;
    const stagedRepository =
      isNativeStagedRepositoryRevision(context.revision) &&
      context.revision.credentialDeployment?.proxyDriverId === this.id;
    if (
      (nativeGit && !repositoryPolicy?.grants.length) ||
      (repositoryPolicy !== undefined &&
        !stagedRepository &&
        (!this.openShellGit ||
          !plan?.repositoryGit ||
          !nativeGit ||
          plan.repositoryGitAuthorization !== "network-policy" ||
          context.revision.executionAdmission.mode !== "protected" ||
          plan.harnessCredentialSource === undefined ||
          !context.revision.repositoryCredentials?.bindings.length ||
          !context.revision.repositoryCredentials.bindings.every(
            ({ profile }) => profile === "github-repository",
          )))
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "Repository network policy requires an admitted native Repository binding or protected selected-repository Git.",
      );
    }
    const workspaceRoute = context.requirements.environment.find(
      ({ name }) => name === WORKSPACE_NODE_ROUTE_ENVIRONMENT,
    );
    if (
      context.revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined &&
      (stagedRepository ||
        workspaceRoute ||
        context.revision.compute.runtimeInputs !== undefined ||
        context.requirements.environment.some(
          ({ name }) => name === WORKSPACE_NODE_SETUP_ENVIRONMENT,
        )) &&
      (!workspaceRoute ||
        !("value" in workspaceRoute) ||
        !admitsFrozenWorkspace(
          context.revision,
          context.requirements.image,
          workspaceRoute.value,
          this.options.integrationMode ?? "legacy",
        ))
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "Repository network policy cannot use OpenShell Workspace node enrollment until its inspected transport is qualified.",
      );
    }
    if (
      plan?.harnessCredentialSource &&
      !isDeepStrictEqual(plan.harnessCredentialSource, context.revision.harnessAuth)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "The protected repository execution must retain its admitted Harness credential source.",
      );
    }
    const egressPolicy =
      plan && protectedEgressPolicy(this.options, context.requirements, context.revision);
    if (plan !== undefined && context.revision.harness.id !== "codex") {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "Protected inference startup enrollment requires the dedicated Codex Harness.",
      );
    }
    if (
      context.revision.harness.mode !== "dedicated" ||
      (context.revision.harness.id !== "codex" && context.revision.harness.id !== "openclaw")
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell SandboxDriver supports only dedicated Codex or OpenClaw Harness revisions.",
      );
    }
    if (
      context.revision.sandboxDriverId !== undefined &&
      context.revision.sandboxDriverId !== this.id
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing an AgentRevision pinned to another Sandbox Driver.",
      );
    }
    if (context.requirements.workloadIdentity !== undefined) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell cannot preserve an Agent ServiceAccount and projected identity token; disable ServicePrincipal credentials or select another Sandbox Driver.",
      );
    }
    labels(context.requirements.labels, "Harness workload labels");
    const sandbox = this.sandboxRef(context);
    const codex = context.revision.harness.id === "codex";
    const client = this.gatewayClientForNamespace(sandbox.namespaceName);
    const workspace = workspaceName(context.namespace);
    if (staged && context.requirements.credentialAttachments.length > 0) {
      credentialPolicyFailure();
    }
    const plugin = staged
      ? undefined
      : openShellPluginPolicy(
          context.revision,
          context.requirements,
          this.options.gateway.managedPluginMiddleware,
          this.options.providers ?? [],
        );
    if (plugin) {
      await verifyManagedPluginRegistration(client, context.signal);
    }
    const mcpPolicies = staged
      ? []
      : openShellManagedMcpPolicies(
          context.revision,
          context.requirements,
          this.options.providers ?? [],
        );
    // Backstop for the admission check (finding 2144): the revision's own policy is immutable,
    // so a retry cannot clear an overlap.
    const gitOverlap =
      stagedRepository ||
      context.revision.repositoryCredentials === undefined ||
      context.requirements.proxyWiring !== undefined
        ? undefined
        : this.gitRouteOverlap(
            context.revision.sandboxPolicy?.defaults ?? networkPolicies(this.options),
            context.revision.sandboxPolicy?.additions ?? [],
          );
    if (gitOverlap !== undefined) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        gitRouteOverlapMessage(gitOverlap),
      );
    }
    // For scoped policy, verify the Setup Secret and Compute route before preparing a Provider.
    const scopedWorkspace =
      context.revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined ||
      context.requirements.environment.some(({ name }) => name === WORKSPACE_NODE_ROUTE_ENVIRONMENT)
        ? await harnessRuntimeCredentials(context)
        : undefined;
    const git =
      stagedRepository || context.revision.repositoryCredentials === undefined
        ? undefined
        : await this.openShellGit!.prepare(
            context.revision,
            client,
            workspace,
            sandbox.resourceName,
            context.signal,
            this.workspaceInitializationPath(context),
            sandboxProviders(this.options, context.requirements),
            this.options.policy.networkPolicies.flatMap((policy) =>
              policy.endpoints.map((endpoint) => endpoint.host),
            ),
            this.retainedGitSandbox(context),
            context.revision.sandboxPolicy?.repositoryNetworkPolicy === undefined
              ? undefined
              : openShellExpectedProviderRule(
                  this.gitRuntimeProviderName(context.revision),
                  runtimeFileProviderNetwork,
                ),
            scopedWorkspace?.binding?.inspected ? scopedWorkspace.binding : undefined,
          );
    if (git && context.requirements.proxyWiring && !context.revision.egressPlan?.repositoryGit) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell Git cannot share the protected execution proxy profile.",
      );
    }
    const checkEffectivePolicy = async () => {
      const config =
        plugin || mcpPolicies.length
          ? await client.getSandboxConfig?.(workspace, sandbox.resourceName, context.signal)
          : undefined;
      if (plugin) {
        verifyPluginRequestGuard(config, plugin, workspace);
      }
      for (const policy of mcpPolicies) {
        verifyManagedMcpPolicy(config, policy, workspace);
      }
    };
    const exposed = exposesHarnessPort(context.requirements, codex);
    if (exposed) {
      harnessTransportVerifier(context.requirements);
    }
    const runtimeFiles = harnessRuntimeFiles(
      context.requirements,
      codex ? "codex" : "openclaw",
      context.revision.egressPlan,
    );
    const runtimeCredentialMaterial = scopedWorkspace ?? (await harnessRuntimeCredentials(context));
    await this.ensureRuntimeProfile(client, workspace, runtimeFiles.profile, context.signal);
    const { name: runtimeProvider } = await this.ensureRuntimeProvider(
      client,
      workspace,
      context,
      runtimeFiles.profile.id,
      { ...runtimeFiles.config, ...runtimeCredentialMaterial.config },
      runtimeCredentialMaterial.credentials,
      runtimeCredentialMaterial.credentialExpirationTimes,
    );
    const serviceExposures = exposed
      ? [
          {
            service: "",
            targetPort: harnessPort(context.requirements),
            authorizationMode: "bearer_passthrough" as const,
          },
        ]
      : [];
    const annotations = {
      "openclaw.dev/namespace-id": context.revision.namespaceId,
      "openclaw.dev/agent-id": context.revision.agentId,
      "openclaw.dev/revision-id": context.revision.id,
      ...(staged ? { "openclaw.dev/configuration-id": context.revision.configurationId } : {}),
      ...this.gitScopeAnnotations(context.revision),
    };
    const selector = { name: sandbox.resourceName, workspace };
    const directBindings =
      context.revision.credentialDeployment?.bindings.filter(
        ({ consumer }) => consumer.kind === "credential_source",
      ) ?? [];
    const providerEnvironment = new Set([
      WORKSPACE_NODE_SETUP_ENVIRONMENT,
      WORKSPACE_NODE_CA_ENVIRONMENT,
      CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT,
      managedCredentialEnvironment,
      managedCredentialAliasesEnvironment,
      ...(!codex
        ? managedInstallsForReleases(context.revision.plugins?.importedReleases).flatMap(
            ({ credentials }) => Object.values(credentials).map((slot) => slot.delivery.env),
          )
        : []),
      ...directBindings.flatMap((binding) => [
        binding.projection.environment,
        ...(this.nativeSourceOwner
          ? [openShellSourceCredentialEnvironment(binding.sourceRef.id)]
          : []),
      ]),
      ...(context.requirements.loginMode === "chatgptAuthTokens" ? ["CODEX_ACCESS_TOKEN"] : []),
      ...Object.keys(runtimeCredentialMaterial.credentials),
      ...(git ? ["GITHUB_TOKEN"] : []),
    ]);
    const launchSpec = this.harnessSpec(
      context,
      runtimeProvider,
      providerEnvironment,
      runtimeCredentialMaterial.binding,
      egressPolicy,
      plugin,
      mcpPolicies,
    );
    let spec = launchSpec;
    if (staged) {
      const { workspaceSetup: _workspaceSetup, ...requirements } = context.requirements;
      const supervisorSpec = this.harnessSpec(
        {
          ...context,
          requirements: {
            ...requirements,
            loginMode: "api_key",
            command: [
              ...RUNTIME_WRAPPER_COMMAND,
              ...nodeProgramArguments(
                stagedHarnessSupervisor(
                  launchSpec.command,
                  !codex && stagedRepository
                    ? repositoryPolicy!.grants.map(({ repository }) => repository)
                    : undefined,
                  // Adoption compares the immutable command, even after a Provider detaches.
                  directBindings.length > 0 && (codex ? "codex" : true),
                ),
              ),
            ],
          },
        },
        runtimeProvider,
        providerEnvironment,
        runtimeCredentialMaterial.binding,
        egressPolicy,
        plugin,
        mcpPolicies,
      );
      spec = {
        ...supervisorSpec,
        policy: stagedCredentialPolicies(
          supervisorSpec.policy,
          context.revision,
          context.revision.sandboxPolicy!,
          undefined,
          this.nativeSourceOwner,
        ).idle as typeof supervisorSpec.policy,
        restart_policy: "SANDBOX_RESTART_POLICY_NEVER",
      };
    }
    const create = {
      ...selector,
      labels: context.requirements.labels,
      annotations,
      spec,
      serviceExposures,
    };
    if (stagedRepository) {
      // Stock Git presents the projected placeholder as Basic auth; OpenShell resolves it only
      // for the exact admitted Repository route. No raw credential enters Harness configuration.
      Object.assign(create.spec.environment, stagedGitClientEnvironment(repositoryPolicy!.grants));
    }
    // Check the final composition against the independently validated setup binding,
    // including absence; a supplied auxiliary rule cannot establish its own authority.
    const expectedWorkspacePolicy =
      runtimeProvider === undefined || runtimeCredentialMaterial.binding === undefined
        ? {}
        : workspaceNodeNetworkPolicy(runtimeCredentialMaterial.binding);
    const composedPolicies = asRecord(create.spec.policy.network_policies);
    for (const { install, network } of mcpPolicies) {
      assertNoManagedMcpRouteOverlap(composedPolicies, install, [network.name]);
    }
    if (
      !composedPolicies ||
      Object.hasOwn(composedPolicies, "workspace-node-enrollment") !==
        Object.hasOwn(expectedWorkspacePolicy, "workspace-node-enrollment") ||
      !isDeepStrictEqual(
        composedPolicies["workspace-node-enrollment"],
        expectedWorkspacePolicy["workspace-node-enrollment"],
      )
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Workspace enrollment policy differs from its Agent-owned binding.",
      );
    }
    if (git) {
      let issueReads = false;
      if (nativeGit) {
        if (!repositoryPolicy || !git.nativePolicy) {
          throw new OpenShellSandboxConfigurationFailure(
            "Native Git requires an admitted repository policy and transport binaries.",
          );
        }
        const rule = compileOpenShellBoundGitRule(
          repositoryPolicy.grants,
          git.provider,
          git.nativePolicy.binaries,
          git.nativePolicy.scopedRest,
        );
        issueReads = rule.endpoints.some(({ host }) => host === "api.github.com");
        if (Object.hasOwn(composedPolicies, rule.name)) {
          throw new OpenShellSandboxConfigurationFailure(
            "Repository network policy rule already exists.",
          );
        }
        create.spec.policy.network_policies = { ...composedPolicies, [rule.name]: rule };
      }
      create.spec.providers.push(git.provider);
      Object.assign(
        create.spec.environment,
        Object.fromEntries(git.environment.map(({ name, value }) => [name, value])),
      );
      if (plan?.repositoryGit) {
        // The protected base was verified before preparing a Provider. Issue-read endpoints
        // require a native selector that leaves those paths to the stock policy and credential.
        const middleware = issueReads
          ? openShellEgressConfiguration(plan, this.options.egress!, context.revision, true)
              .network_middlewares
          : create.spec.policy.network_middlewares;
        const policy = asRecord(middleware);
        if (!isDeepStrictEqual(policy?.["oce-prepared-git"], git.middlewares["oce-prepared-git"])) {
          throw new OpenShellSandboxConfigurationFailure(
            "Git middleware differs from its protected admission.",
          );
        }
        if (issueReads) {
          Object.assign(create.spec.policy, { network_middlewares: middleware });
        }
      } else {
        Object.assign(create.spec.policy, { network_middlewares: git.middlewares });
      }
      const readOnly = create.spec.policy.filesystem.read_only;
      readOnly.push(...git.readOnlyPaths.filter((path) => !readOnly.includes(path)));
      // These delivery modes qualify a specific launcher and supervisor during deployment.
      if (
        context.revision.egressPlan?.repositoryGitAuthorization === "request-hook-observed" ||
        (context.revision.executionAdmission.version === 9 &&
          context.revision.egressPlan?.repositoryGitAuthorization === "network-policy")
      ) {
        create.spec.restart_policy = "SANDBOX_RESTART_POLICY_NEVER";
      }
      const continuity = this.gitContinuity(context);
      // Only the independent model attachment selected by this revision can survive Git expiry.
      const auth = context.revision.harnessAuth;
      const originalModel =
        auth?.method === "credential_source" &&
        context.requirements.credentialAttachments.some(
          (a) => a.sourceId === auth.sourceId && a.ref === continuity?.model,
        );
      await this.openShellGit!.bind(
        context.revision.id,
        (observed, signal, sourcePolicy) =>
          this.verifyGitSandbox(client, observed, create, signal, sourcePolicy),
        originalModel ? continuity : undefined,
      );
    }
    const prepared = context.requirements.proxyWiring;
    const result = immutableCopy({
      ...sandbox,
      ...(prepared === undefined
        ? {}
        : {
            proxyWiring: {
              plan: prepared.plan,
              configuration: create.spec.policy,
            },
          }),
    });
    const reconciled = await this.reconcileHarness(
      context,
      result,
      create,
      git?.existingSandboxId,
      plugin,
      mcpPolicies,
    );
    await checkEffectivePolicy();
    if (!staged) {
      await this.initializeWorkspace(context, reconciled, client);
    }
    return reconciled;
  }

  protected harnessSpec(
    context: SandboxHarnessContext,
    runtimeProvider: string,
    providerEnvironment: ReadonlySet<string>,
    binding?: WorkspaceNodeBinding,
    egressPolicy?: Readonly<Record<string, unknown>>,
    plugin?: ReturnType<typeof openShellPluginPolicy>,
    mcpPolicies: ReturnType<typeof openShellManagedMcpPolicies> = [],
  ) {
    return sandboxSpec(
      this.options,
      context.revision,
      context.requirements,
      runtimeProvider,
      providerEnvironment,
      binding,
      egressPolicy,
      plugin,
      mcpPolicies,
    );
  }

  protected harnessSpecForLayout(
    context: SandboxHarnessContext,
    runtimeProvider: string,
    providerEnvironment: ReadonlySet<string>,
    binding: WorkspaceNodeBinding | undefined,
    layout: OpenShellHarnessLayout,
    plugin?: ReturnType<typeof openShellPluginPolicy>,
    mcpPolicies: ReturnType<typeof openShellManagedMcpPolicies> = [],
  ) {
    return sandboxLaunchSpec(
      this.options,
      context.revision,
      context.requirements,
      layout,
      runtimeProvider,
      providerEnvironment,
      binding,
      context.revision.egressPlan === undefined
        ? undefined
        : protectedEgressPolicy(this.options, context.requirements, context.revision),
      plugin,
      mcpPolicies,
    );
  }

  protected harnessFilesystemPolicy(
    workspacePath: string,
    mounts: readonly { readonly mount_path: string; readonly read_only: boolean }[],
  ) {
    return filesystemPolicy(this.options, { mount_path: workspacePath, read_only: false }, mounts);
  }

  protected gitScopeAnnotations(_revision: Readonly<AgentRevision>): Record<string, string> {
    return {};
  }

  protected retainedGitSandbox(
    _context: SandboxHarnessContext,
  ): ((sandbox: OpenShellSandboxResponse) => Promise<void>) | undefined {
    return undefined;
  }

  protected async verifyGitSandbox(
    _client: OpenShellGatewayClient,
    observed: OpenShellSandboxResponse,
    create: Omit<OpenShellSandboxCreateRequest, "requestId">,
    _signal: AbortSignal,
    _sourcePolicy?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    verifyExistingSandbox(observed, { ...create, requestId: "observation" });
  }

  protected async reconcileHarness(
    context: SandboxHarnessContext,
    sandbox: SandboxResourceRef,
    create: Omit<OpenShellSandboxCreateRequest, "requestId" | "spec"> & {
      readonly spec: ReturnType<OpenShellSandboxDriver["harnessSpec"]>;
    },
    existingSandboxId?: string,
    plugin?: ReturnType<typeof openShellPluginPolicy>,
    mcpPolicies: ReturnType<typeof openShellManagedMcpPolicies> = [],
  ): Promise<SandboxResourceRef> {
    const client = this.gatewayClientForNamespace(sandbox.namespaceName);
    const workspace = workspaceName(context.namespace);
    const selector = { name: sandbox.resourceName, workspace };
    const enrollForAudit = (live: OpenShellSandboxResponse) =>
      this.enrollForAudit(context.revision, live);
    const requestIds = createRequestIds(context.revision.id);
    const codex = context.revision.harness.id === "codex";
    const exposed = exposesHarnessPort(context.requirements, codex);
    // Every reconcile pass reaches here. Re-sending CreateSandbox for a Sandbox that
    // exists would hit the gateway's request_id replay, which refuses a changed spec
    // (REQUEST_ID_PAYLOAD_MISMATCH) and forgets the create after 24 h (ALREADY_EXISTS).
    // GetSandbox also answers NOT_FOUND for a Sandbox this identity may not see (finding
    // 1676). That is safe here without a Workspace read: nothing is recorded as gone, and
    // CreateSandbox keeps PERMISSION_DENIED for a non-member, so a hidden Sandbox is neither
    // adopted nor created over; the create fails with SANDBOX_GATEWAY_UNAUTHORIZED below.
    const refused = gatewayIdentityRefusal(
      workspace,
      `Sandbox ${sandbox.resourceName} cannot be created or adopted`,
    );
    let existing = await refused(() => client.getSandbox(selector, context.signal));
    if (existingSandboxId && existing?.id !== existingSandboxId) {
      throw new OpenShellSandboxConfigurationFailure(
        "The standing Git execution is no longer present.",
      );
    }
    if (!codex && existing === undefined) {
      await prepareNativeWorkspace(context, this.options, sandbox);
    }
    // A refused request_id ran nothing, but its earlier call may still create the Sandbox,
    // so the next ID is tried only after GetSandbox finds none. The Sandbox name is unique
    // per Workspace, so concurrent attempts yield one Sandbox and ALREADY_EXISTS adopts it.
    let refusal: OpenShellRequestReplayRefusedError | undefined;
    for (let attempt = 0; existing === undefined; attempt++) {
      if (attempt === requestIds.length) {
        // A last refusal of REQUEST_REPLAY_UNAVAILABLE can also mean unreadable gateway key
        // material, which a new revision would not fix.
        const remedy =
          refusal?.reason === "REQUEST_REPLAY_UNAVAILABLE"
            ? "check that the gateway's JWT or TLS key material is readable, or deploy a new revision"
            : "deploy a new revision";
        throw new OpenShellSandboxConfigurationFailure(
          `OpenShell refused all ${requestIds.length} create request IDs for Sandbox ${sandbox.resourceName} (last: ${refusal?.message}); ${remedy}.`,
        );
      }
      let created;
      let alreadyExists = false;
      try {
        created = await refused(() =>
          client.createSandbox({ ...create, requestId: requestIds[attempt]! }, context.signal),
        );
      } catch (error) {
        if (error instanceof OpenShellRequestReplayRefusedError) {
          refusal = error;
        } else if (error instanceof OpenShellSandboxAlreadyExistsError) {
          alreadyExists = true;
        } else {
          throw error;
        }
      }
      if (created !== undefined) {
        if (created.name !== sandbox.resourceName) {
          throw new OpenShellSandboxConfigurationFailure(
            "OpenShell returned a different Sandbox name than requested.",
            "OPENSHELL_SANDBOX_IDENTITY_MISMATCH",
          );
        }
        if (exposed) {
          validateHarnessServiceUrl(created.serviceUrls[""]);
          if (!codex && context.workspaceNodeEnrolled === true) {
            // A Sandbox created again after the node enrolled (the stale one was removed)
            // gets the exposure its immutable request carries and loses it at once: nothing
            // of Compute's listens there any more (finding 1657).
            await this.withdrawNativeExposure(
              client,
              workspace,
              sandbox.resourceName,
              context.signal,
            );
          }
        } else if (Object.keys(created.serviceUrls).length !== 0) {
          throw new OpenShellSandboxConfigurationFailure(
            "OpenShell exposed an unexpected service for the native OpenClaw Harness.",
            "OPENSHELL_HARNESS_SERVICE_INVALID",
          );
        }
        await enrollForAudit(created);
        if (this.options.startupDelayMs !== undefined) {
          // TODO(openshell-service-readiness): Replace this bounded compatibility
          // delay when OpenShell reports that an exposed Sandbox service is ready.
          await delay(this.options.startupDelayMs, undefined, { signal: context.signal });
        }
        return sandbox;
      }
      existing = await refused(() => client.getSandbox(selector, context.signal));
      if (existing === undefined && alreadyExists) {
        throw new OpenShellSandboxConfigurationFailure(
          `OpenShell Sandbox ${sandbox.resourceName} disappeared during creation.`,
        );
      }
    }
    // DetachSandboxProvider removes the provider, but keeps the Sandbox's original launch
    // environment and policy. A replacement is created above without either plugin setting.
    let expectedSpec = create.spec;
    if (
      !plugin &&
      managedCredentialBinding(context.revision.plugins?.plugins, managedGoogleInstall)
    ) {
      const previous = googleRequestPolicyFromSandbox(existing.spec?.policy);
      if (previous) {
        expectedSpec = {
          ...expectedSpec,
          environment: {
            ...expectedSpec.environment,
            [managedCredentialEnvironment]: previous.environment,
          },
          policy: {
            ...expectedSpec.policy,
            network_middlewares: previous.middlewares,
            network_policies: { ...expectedSpec.policy.network_policies, ...previous.networks },
          },
        };
      }
    }
    const previousMcpRules = asRecord(asRecord(existing.spec?.policy)?.network_policies);
    for (const install of managedMcpInstalls) {
      // Native detach preserves the original launch policy. Reconstruct it from the revision.
      const binding = managedMcpCredentialBinding(context.revision.plugins?.plugins, install);
      const network = managedMcpNetwork(install, binding?.toolNames ?? []);
      if (
        !mcpPolicies.some((policy) => policy.install.id === install.id) &&
        sameOpenShellPolicy(previousMcpRules?.[network.name], network)
      ) {
        expectedSpec = {
          ...expectedSpec,
          policy: {
            ...expectedSpec.policy,
            network_policies: { ...expectedSpec.policy.network_policies, [network.name]: network },
          },
        };
      }
    }
    // Exact provider equality also verifies that a withdrawn provider is absent.
    verifyExistingSandbox(existing, { ...create, spec: expectedSpec, requestId: requestIds[0]! });
    if (existing.phase === "SANDBOX_PHASE_DELETING" || existing.phase === 4) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell Sandbox ${sandbox.resourceName} is being deleted; it can be created again once deletion finishes.`,
      );
    }
    if (STOPPED_SANDBOX_PHASES.has(existing.phase ?? "")) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell Sandbox ${sandbox.resourceName} has stopped; remove the stale Sandbox before retrying.`,
      );
    }
    if (exposed && !codex && context.workspaceNodeEnrolled === true) {
      // The worker's node has enrolled: Compute reads nothing more through the exposure,
      // so a Sandbox adopted after enrollment is without it (finding 1657). A withdrawal
      // the enrolling pass could not finish is completed here.
      await this.withdrawNativeExposure(client, workspace, sandbox.resourceName, context.signal);
    } else if (exposed) {
      // The spec match above already proves the live Sandbox was created with this
      // exposure, so a missing service is an anomaly, not an older Sandbox.
      const service = await client.getService(workspace, sandbox.resourceName, "", context.signal);
      if (
        service === undefined ||
        service.targetPort !== harnessPort(context.requirements) ||
        !["SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH", 2].includes(service.authorizationMode)
      ) {
        const recovery =
          !codex && service === undefined
            ? "this revision has no verified workspace-node enrollment. Stop the Agent, wait for shutdown, then deploy a new revision."
            : "remove the stale Sandbox before retrying.";
        throw new OpenShellSandboxConfigurationFailure(
          `OpenShell Sandbox ${sandbox.resourceName} exists without its exact bearer-passthrough Harness service; ${recovery}`,
          "OPENSHELL_HARNESS_SERVICE_INVALID",
        );
      }
      validateHarnessServiceUrl(service.url);
    }
    await enrollForAudit(existing);
    return sandbox;
  }

  private async enrollForAudit(
    revision: Readonly<AgentRevision>,
    live: OpenShellSandboxResponse,
  ): Promise<void> {
    if (this.runtimeAudit === undefined) {
      return;
    }
    if (
      live.id === undefined ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(live.id) ||
      live.annotations["openclaw.dev/namespace-id"] !== revision.namespaceId ||
      live.annotations["openclaw.dev/agent-id"] !== revision.agentId ||
      live.annotations["openclaw.dev/revision-id"] !== revision.id
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "OpenShell returned no revision-owned Sandbox ID for audit.",
      );
    }
    await this.runtimeAudit.bind(revision, live.id);
  }

  async enrollStagedHarnessAudit(context: SandboxHarnessContext, sandboxId: string): Promise<void> {
    if (this.runtimeAudit === undefined) {
      return;
    }
    this.requireStagedRevision(context);
    const ref = this.sandboxRef(context);
    const workspace = workspaceName(context.namespace);
    const refused = gatewayIdentityRefusal(
      workspace,
      `Sandbox ${ref.resourceName} cannot be enrolled for audit`,
    );
    const live = await refused(() =>
      this.gatewayClientForNamespace(ref.namespaceName).getSandbox(
        { workspace, name: ref.resourceName },
        context.signal,
      ),
    );
    if (live === undefined || live.id !== sandboxId) {
      throw new OpenShellSandboxConfigurationFailure("The staged Sandbox target is unavailable.");
    }
    await this.enrollForAudit(context.revision, live);
  }

  gitRuntimeProviderName(revision: Readonly<AgentRevision>): string {
    return runtimeProviderName(revision.id);
  }

  /** OpenShell owns execution identity. Provider receipts separately verify the current
   * authenticated supervisor and workload boundary; OCE never inspects their Pods. */
  private gitContinuity(context: SandboxNamespaceContext & { revision: Readonly<AgentRevision> }) {
    const { revision } = context;
    const auth = revision.harnessAuth;
    // Never substitute the runtime-files provider: it confers no independent inference authority.
    const plan = revision.egressPlan;
    const retained =
      auth?.method === "credential_source" &&
      (!plan || (plan.repositoryGit && isDeepStrictEqual(plan.harnessCredentialSource, auth))) &&
      openShellProviderName(auth.sourceId);
    if (
      !retained ||
      revision.namespaceId !== context.namespace.id ||
      revision.sandboxDriverId !== this.id
    ) {
      return;
    }
    const client = this.gatewayClientForNamespace(context.namespace.name);
    const ref = this.sandboxRef(context);
    const workspace = workspaceName(context.namespace);
    return {
      model: retained,
      runtime: this.gitRuntimeProviderName(revision),
      policy: (sandbox: OpenShellSandboxResponse, signal: AbortSignal) =>
        this.networkPolicyBaseline(
          client,
          { workspace, sandbox: ref.resourceName },
          sandbox,
          revision,
          signal,
        ),
      execution: async (expected: OpenShellSandboxResponse, signal: AbortSignal) => {
        const box = await client.getSandbox({ workspace, name: ref.resourceName }, signal);
        signal.throwIfAborted();
        if (
          !expected.id ||
          box?.id !== expected.id ||
          box.name !== ref.resourceName ||
          box.workspace !== workspace ||
          box.annotations["openclaw.dev/namespace-id"] !== context.namespace.id ||
          box.annotations["openclaw.dev/agent-id"] !== revision.agentId ||
          box.annotations["openclaw.dev/revision-id"] !== revision.id ||
          ![2, "SANDBOX_PHASE_READY"].includes(box.phase as string | number) ||
          !box.mainProcessInstanceId ||
          box.mainProcessInstanceId !== expected.mainProcessInstanceId ||
          !box.mainProcessStartedAt ||
          !Number.isFinite(Date.parse(box.mainProcessStartedAt)) ||
          box.mainProcessStartedAt !== expected.mainProcessStartedAt
        ) {
          return;
        }
        // Authorization belongs to this revision's ongoing Sandbox execution. The double
        // read above and Provider readiness separately verify the current runtime.
        return JSON.stringify([
          workspace,
          box.id,
          context.namespace.id,
          revision.agentId,
          revision.id,
        ]);
      },
    };
  }

  /** The existing OpenShell execution identity for a read-only standing execution check. */
  standingGitExecution(context: SandboxNamespaceContext & { revision: Readonly<AgentRevision> }) {
    this.requireLegacyIntegration("observe standing repository execution");
    const continuity = this.gitContinuity(context);
    if (continuity) {
      const sandbox = this.sandboxRef(context);
      return {
        continuity,
        client: this.gatewayClientForNamespace(sandbox.namespaceName),
        workspace: workspaceName(context.namespace),
        sandbox: sandbox.resourceName,
      };
    }
  }

  async observeHeldRepositoryGitPreview(
    context: SandboxHarnessStatusContext,
  ): Promise<"held" | "installed" | undefined> {
    const revision = context.revision;
    const plan = revision.egressPlan;
    const git = this.openShellGit;
    if (
      !git ||
      !(
        plan?.repositoryGitAuthorization === "online-request" ||
        (revision.executionAdmission.version === 9 &&
          plan?.repositoryGitAuthorization === "network-policy") ||
        (revision.executionAdmission.version === 6 &&
          plan?.repositoryGitAuthorization === "request-hook-observed" &&
          workspaceName(context.namespace) === git.configuration.observedHookPreviewWorkspace)
      )
    ) {
      return;
    }
    const { client, service } = await this.exactHarnessService(
      context,
      "observe the held Git preview",
    );
    const path = HARNESS_EGRESS_ENROLLMENT_PATH;
    const token = context.transportToken;
    const signal = context.signal;
    const doc = await client.getServiceDocument(service.url, path, token, signal);
    if (doc.status !== 200) {
      // Native Codex can answer ordinary HTTP with 400 after the launch endpoint closes.
      // Only our recorded ACK and an authenticated serving socket confirm this release.
      return (doc.status === 400 || doc.status === 404) &&
        git.previewReleased(revision.id) &&
        (await client.serviceWebSocketHandshake(service.url, token, signal))
        ? "installed"
        : undefined;
    }
    const { profile, startupId, ...identity } = asRecord(doc.json) ?? {};
    if (
      profile !== COMPUTE_RELEASE_PROFILE ||
      typeof startupId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(startupId) ||
      !isDeepStrictEqual(identity, harnessEgressEnrollment(plan))
    ) {
      return;
    }
    return git.observeHeldPreview(revision.id, startupId, signal, async (probePath) => {
      const result = await client.postServiceDocument(
        service.url,
        path,
        token,
        { startupId, probePath },
        signal,
      );
      if (result.status === 200) {
        return result.json;
      }
      // Keep refusal details separate from a successful observation transcript.
      return { probeFailure: result.json };
    });
  }

  async enrollHarness(
    context: SandboxHarnessStatusContext,
    installation: EgressInstallation,
    release: (
      startupId: string,
      evidenceExpiresAt?: number,
    ) => Promise<Readonly<Record<string, unknown>>>,
  ): Promise<void> {
    assertNoRepositoryEnrollment(context, this.openShellGit);
    if (
      !context.revision.egressPlan ||
      !isDeepStrictEqual(installation.plan, context.revision.egressPlan)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Harness enrollment must match the admitted egress plan.",
      );
    }
    const { client, service } = await this.exactHarnessService(
      context,
      "enroll a protected Harness",
    );
    const ref = this.sandboxRef(context);
    const sandbox = await client.getSandbox(
      { name: ref.resourceName, workspace: workspaceName(context.namespace) },
      context.signal,
    );
    if (sandbox?.id !== installation.sandboxId) {
      throw new OpenShellSandboxConfigurationFailure(
        "Harness enrollment must match the installed Sandbox.",
      );
    }
    const document = await client.getServiceDocument(
      service.url,
      HARNESS_EGRESS_ENROLLMENT_PATH,
      context.transportToken,
      context.signal,
    );
    // A service may still be starting, or may already serve Codex/a held failure.
    // Normal Harness observation decides readiness; none of these answers releases startup.
    const preview =
      installation.plan.repositoryGitAuthorization === "request-hook-observed" ||
      installation.plan.repositoryGitAuthorization === "online-request" ||
      (context.revision.executionAdmission.version === 9 &&
        installation.plan.repositoryGitAuthorization === "network-policy");
    if (document.status !== 200) {
      if (
        preview &&
        !(
          (document.status === 400 || document.status === 404) &&
          this.openShellGit?.previewReleased(context.revision.id) &&
          (await client.serviceWebSocketHandshake(
            service.url,
            context.transportToken,
            context.signal,
          ))
        )
      ) {
        throw new OpenShellSandboxConfigurationFailure(
          "Cannot verify the observed-hook launcher's release.",
        );
      }
      return;
    }
    const challenge = asRecord(document.json);
    const { profile, startupId, ...binding } = challenge ?? {};
    if (
      !challenge ||
      profile !== COMPUTE_RELEASE_PROFILE ||
      typeof startupId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(startupId) ||
      !isDeepStrictEqual(binding, harnessEgressEnrollment(installation.plan))
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Harness enrollment challenge does not match the admitted execution.",
      );
    }
    const deliver = async (body: Readonly<Record<string, unknown>>): Promise<boolean> => {
      const released = await client.postServiceDocument(
        service.url,
        HARNESS_EGRESS_ENROLLMENT_PATH,
        context.transportToken,
        body,
        context.signal,
      );
      // A restarted Harness refuses the old challenge. The next reconcile observes
      // fresh evidence; the observed preview instead ends this route and does not replay.
      if (released.status === 409 || released.status === 410) {
        return false;
      }
      if (
        released.status !== 200 ||
        !isDeepStrictEqual(released.json, { enrolled: true, startupId })
      ) {
        throw new OpenShellSandboxConfigurationFailure("Harness enrollment was not acknowledged.");
      }
      return true;
    };
    if (preview) {
      await this.openShellGit!.releasePreview(
        context.revision.id,
        startupId,
        { prepare: (expiresAt) => release(startupId, expiresAt), deliver },
        context.signal,
      );
    } else {
      await deliver(await release(startupId));
    }
  }

  /**
   * Drops the dedicated OpenClaw worker's bearer-passthrough exposure once its node has
   * enrolled. OpenShell routes the exposure to the Sandbox without authenticating the caller,
   * and nothing of Compute's listens on the worker's transport port after enrollment, so the
   * exposure would otherwise hand agent-run code an inbound channel for the Sandbox's lifetime
   * (finding 1657). Fails closed: resolves only once OpenShell confirms the service gone.
   */
  async withdrawHarnessExposure(context: SandboxHarnessWithdrawalContext): Promise<void> {
    this.requireLegacyIntegration("withdraw a Harness exposure");
    if (
      context.revision.harness.mode !== "dedicated" ||
      context.revision.harness.id !== "openclaw"
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell withdraws a Harness exposure only for dedicated OpenClaw revisions; a Codex Harness keeps its exposure as the Gateway transport.",
      );
    }
    if (context.revision.sandboxDriverId !== this.id) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to withdraw a Harness exposure for another Sandbox Driver.",
      );
    }
    const sandbox = this.sandboxRef(context);
    await this.withdrawNativeExposure(
      this.gatewayClientForNamespace(sandbox.namespaceName),
      workspaceName(context.namespace),
      sandbox.resourceName,
      context.signal,
    );
  }

  protected async withdrawNativeExposure(
    client: OpenShellGatewayClient,
    workspace: string,
    sandbox: string,
    signal: AbortSignal,
  ): Promise<void> {
    // A refusal from any of the three calls is the same lost or expired identity: the
    // deployment fails with that code instead of spending its attempts on a generic failure.
    const unconfirmed = `the Harness exposure of Sandbox ${sandbox} cannot be confirmed withdrawn`;
    const refused = gatewayIdentityRefusal(workspace, unconfirmed);
    // Read first: after the first withdrawal every reconcile pass passes here, and a
    // DeleteService per pass would be a gateway mutation per pass for nothing.
    const read = () => client.getService(workspace, sandbox, "", signal);
    // An absent service is withdrawn only once GetWorkspace proves the identity still sees the
    // Workspace and a second read still finds none (findings 1670, 1692); a service the second
    // read finds is deleted. The next worker start's sweep reads the service again.
    const exposed =
      (await refused(read)) ??
      (await confirmSandboxAbsent(
        client,
        workspace,
        signal,
        refused,
        () =>
          new OpenShellSandboxConfigurationFailure(
            `OpenShell reports no Workspace ${workspace}, so ${unconfirmed}.`,
          ),
        read,
      ));
    if (exposed !== undefined) {
      await refused(() => client.deleteService(workspace, sandbox, "", signal));
    }
  }

  protected workspaceInitializationPath(context: SandboxHarnessContext): string {
    return sandboxDataMount(this.options, context.requirements).mount_path;
  }

  protected async initializeWorkspace(
    context: SandboxHarnessContext,
    sandbox: SandboxResourceRef,
    client: OpenShellGatewayClient,
  ): Promise<boolean> {
    const setup = context.requirements.workspaceSetup;
    if (setup === undefined) {
      return true;
    }
    const workspace = workspaceName(context.namespace);
    const current = await client.getSandbox(
      { workspace, name: sandbox.resourceName },
      context.signal,
    );
    // Supervisor readiness permits private exec; the Harness is still waiting for
    // the completion marker. A later reconciliation handles a still-starting Pod.
    // NOT_FOUND here (also a Sandbox hidden from this identity, finding 1676) only defers the
    // setup: this pass read or created the Sandbox a moment ago, so it is a flap within one
    // pass, nothing is recorded as gone, and the next pass's create fails closed.
    if (current?.phase !== "SANDBOX_PHASE_READY" && current?.phase !== 2) {
      return false;
    }
    let exit: number;
    try {
      const secret = await kubernetes(context).read({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { namespace: sandbox.namespaceName, name: setup.secretKeyRef.name },
      });
      const metadata = asRecord(secret?.metadata);
      const labels = asRecord(metadata?.labels);
      const encoded = asRecord(asRecord(secret)?.data)?.[setup.secretKeyRef.key];
      if (
        metadata?.namespace !== sandbox.namespaceName ||
        labels?.[OPENSHELL_NAMESPACE_LABEL] !== context.revision.namespaceId ||
        labels?.["openclaw.dev/agent"] !== context.revision.agentId ||
        typeof encoded !== "string" ||
        encoded.length > 540_000
      ) {
        throw new Error();
      }
      const value = Buffer.from(encoded, "base64").toString("utf8");
      const payload = asRecord(JSON.parse(value));
      if (
        Buffer.byteLength(value, "utf8") > 400_000 ||
        payload?.id !== setup.id ||
        payload.namespaceId !== context.revision.namespaceId ||
        payload.agentId !== context.revision.agentId ||
        payload.defaultsId !== setup.defaultsId
      ) {
        throw new Error();
      }
      exit = await client.execSandbox(
        {
          workspace,
          sandbox: sandbox.resourceName,
          command: ["/usr/local/bin/node", "-e", WORKSPACE_SETUP_EXEC],
          environment: {
            HOME: this.harnessHome,
            OPENCLAW_STATE_DIR: `${this.harnessHome}/.openclaw`,
            OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF: "1",
            OPENCLAW_WORKSPACE_DIR: this.workspaceInitializationPath(context),
            OPENCLAW_EXECUTABLE: "/app/openclaw.mjs",
          },
          stdin: value,
          timeoutSeconds: 300,
        },
        context.signal,
      );
    } catch (error) {
      context.signal.throwIfAborted();
      // Neither API/parser diagnostics nor remote output may disclose initial files.
      const grpcStatus = asRecord(error)?.grpcStatus;
      const detail =
        typeof grpcStatus === "number" &&
        Number.isInteger(grpcStatus) &&
        grpcStatus >= 0 &&
        grpcStatus <= 16
          ? ` (gRPC status ${grpcStatus})`
          : "";
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell workspace initialization failed${detail}.`,
        "OPENSHELL_WORKSPACE_INITIALIZATION_FAILED",
      );
    }
    if (exit === WORKSPACE_SETUP_REFUSED_EXIT_STATUS) {
      // Every retry would refuse the same way: fail the deployment now, as Kubernetes Compute
      // does for its init container (finding 1708).
      throw new SandboxWorkspaceSetupRefusedError("OpenShell workspace initialization refused.");
    }
    if (exit !== 0) {
      let detail = `initializer exit ${exit}`;
      if (exit === WORKSPACE_SETUP_NATIVE_FAILED_EXIT_STATUS) {
        detail = `native setup failed; ${detail}`;
      } else if (exit === WORKSPACE_SETUP_NATIVE_TIMEOUT_EXIT_STATUS) {
        detail = `native setup timed out; ${detail}`;
      }
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell workspace initialization failed (${detail}).`,
        "OPENSHELL_WORKSPACE_INITIALIZATION_FAILED",
      );
    }
    return true;
  }

  async harnessEndpoint(context: SandboxHarnessContext): Promise<SandboxHarnessEndpoint> {
    if (context.revision.harness.id !== "codex") {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell exposes a provider-owned Harness endpoint only for dedicated Codex revisions.",
      );
    }
    const { service } = await this.exactHarnessService(context, "resolve a Harness endpoint");
    const caBundle = this.backend.client.publicRootCertificate();
    return Object.freeze({
      url: harnessWebSocketUrl(service.advertisedUrl),
      workspaceRoot: this.options.kubernetes.sandboxDataMount.mountPath,
      codexPermissionProfile: ":danger-full-access",
      ...(caBundle === undefined ? {} : { tls: Object.freeze({ caBundle }) }),
    });
  }

  /**
   * Observes the Harness through its bearer-passthrough exposure, as the Agent Gateway reaches a
   * Codex Harness. A Harness holding a startup failure (for example a failed model probe) serves
   * that failure on the exposed port in place of Codex, or in place of the dedicated OpenClaw
   * worker's node. Dedicated Codex also checks the serving process's permission requirements.
   * Provider-managed PATs additionally require the serving process's authentication status.
   * Anything else, including OpenShell's own `502` while nothing listens, is still starting.
   */
  async harnessStatus(context: SandboxHarnessStatusContext): Promise<SandboxHarnessStatus> {
    return this.readHarnessStatus(context);
  }

  /** The same read with only the Harness port of the requirements, as a stop knows them. */
  async readHarnessStatus(context: OpenShellHarnessStatusContext): Promise<SandboxHarnessStatus> {
    context.signal.throwIfAborted();
    if (context.revision.harness.id === "openclaw" && context.workspaceNodeEnrolled === true) {
      // The exposure is withdrawn with enrollment, and nothing of Compute's listens there.
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to observe a dedicated OpenClaw worker whose node has enrolled; its Harness exposure is withdrawn.",
      );
    }
    try {
      const { client, service } = await this.exactHarnessService(context, "observe a Harness");
      context.signal.throwIfAborted();
      // Handshake first, so a serving app-server never receives a plain request. A
      // Harness wrapper holding a startup failure answers the upgrade 503 with the held
      // code and serves the failure itself on the status path.
      const auth = context.revision.harnessAuth;
      if (context.revision.harness.id === "codex") {
        const stagedPat =
          context.revision.executionAdmission.version === 8 &&
          context.revision.executionAdmission.mode === "standalone" &&
          context.revision.harness.mode === "dedicated" &&
          auth.method === "credential_source" &&
          auth.tokenServiceInstanceId !== undefined &&
          auth.sourceType === "static" &&
          context.revision.credentialDeployment?.bindings.some(
            ({ bindingRef, consumer, sourceRef, projection }) =>
              consumer.kind === "model" &&
              consumer.providerId === "codex" &&
              sourceRef.kind === "credential_source" &&
              sourceRef.namespaceId === context.revision.namespaceId &&
              sourceRef.id === auth.sourceId &&
              projection.environment === "CODEX_ACCESS_TOKEN" &&
              bindingUsesHeader(context.revision.credentialDeployment, bindingRef, "authorization"),
          ) === true;
        const status = await client.serviceCodexReadinessStatus(
          service.url,
          context.transportToken,
          stagedPat || (auth?.method === "credential_source" && auth.loginMode === "codex_pat"),
          context.signal,
        );
        context.signal.throwIfAborted();
        if (typeof status === "object") {
          throw new ActivationFailedError(
            "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE",
            "The Codex Harness reports managed permission requirements incompatible with activation.",
            status.permissionDenials,
          );
        }
        if (status === "requirements-too-large") {
          throw new ActivationFailedError(
            "RUNTIME_CODEX_REQUIREMENTS_TOO_LARGE",
            "The Codex Harness requirements reply exceeds the supported size limit.",
          );
        }
        if (status !== "unavailable") {
          return Object.freeze({ state: status });
        }
      } else {
        const serving = await client.serviceWebSocketHandshake(
          service.url,
          context.transportToken,
          context.signal,
        );
        context.signal.throwIfAborted();
        if (serving) {
          return Object.freeze({ state: "serving" });
        }
      }
      const document = await client.getServiceDocument(
        service.url,
        HARNESS_RUNTIME_STATUS_PATH,
        context.transportToken,
        context.signal,
      );
      context.signal.throwIfAborted();
      const runtimeFailure = asRecord(document.json)?.runtimeFailure;
      return document.status === 200 && runtimeFailure !== undefined
        ? Object.freeze({ state: "failed", runtimeFailure })
        : Object.freeze({ state: "starting" });
    } catch (error) {
      context.signal.throwIfAborted();
      // A gateway that does not answer, over gRPC or its service listener, is no evidence
      // about the Harness: the read waits for convergence without spending the revision's
      // attempt budget (finding 1658). Refusals and invalid answers keep their classes, and
      // so does the client's own transient class (OpenShellAdmissionLimitError), which is
      // not a DependencyUnavailableError.
      if (error instanceof DependencyUnavailableError) {
        throw new TransientDependencyError(
          "sandbox_gateway",
          error instanceof OpenShellServiceTransportError ? error.reason : "unavailable",
          "OpenShell did not answer the Harness status read.",
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * The exact bearer-passthrough exposure of the revision's Harness: Codex always has one, a
   * dedicated OpenClaw worker has one because Compute asked for it. Anything else fails closed.
   */
  private async exactHarnessService(
    context: OpenShellHarnessStatusContext | SandboxHarnessContext,
    operation: string,
  ): Promise<{
    readonly client: OpenShellGatewayClient;
    readonly service: NonNullable<Awaited<ReturnType<OpenShellGatewayClient["getService"]>>>;
  }> {
    this.requireLegacyIntegration(operation);
    const codex = context.revision.harness.id === "codex";
    if (
      context.revision.harness.mode !== "dedicated" ||
      (!codex && context.revision.harness.id !== "openclaw")
    ) {
      throw new SandboxRevisionUnsupportedError(
        "SANDBOX_HARNESS_UNSUPPORTED",
        "OpenShell exposes a provider-owned Harness only for dedicated Codex or OpenClaw revisions.",
      );
    }
    if (context.revision.sandboxDriverId !== this.id) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to resolve a Harness endpoint for another Sandbox Driver.",
      );
    }
    const sandbox = this.sandboxRef(context);
    const client = this.gatewayClientForNamespace(sandbox.namespaceName);
    const service = await client.getService(
      workspaceName(context.namespace),
      sandbox.resourceName,
      "",
      context.signal,
    );
    if (
      service === undefined ||
      service.targetPort !== harnessPort(context.requirements) ||
      !["SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH", 2].includes(service.authorizationMode)
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        codex
          ? "OpenShell did not expose the exact Codex bearer-passthrough service."
          : "OpenShell did not expose the exact OpenClaw worker bearer-passthrough service.",
        "OPENSHELL_HARNESS_SERVICE_INVALID",
      );
    }
    return { client, service };
  }

  async cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void> {
    if (context.revision) {
      this.openShellGit?.withdraw(context.revision.id);
    } else {
      this.openShellGit?.withdrawNamespace(context.namespace.id);
    }
    try {
      await this.cleanupResources(context);
    } catch (error) {
      // Revision cleanup keeps its errors: only the Namespace steps classify a refusal.
      throw context.revision === undefined ? namespaceRefusal(error) : error;
    }
  }

  private async cleanupResources(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void> {
    if (context.revision !== undefined) {
      this.requireLegacyIntegration("clean up a revision");
      if (
        context.revision.namespaceId !== context.namespace.id ||
        context.revision.sandboxDriverId !== this.id
      ) {
        throw new OpenShellSandboxConfigurationFailure(
          "Refusing to delete a Sandbox outside its selected AgentRevision and Namespace.",
        );
      }
      const sandbox = this.sandboxRef({ namespace: context.namespace, revision: context.revision });
      if (
        context.revision.harness.mode === "dedicated" &&
        context.revision.harness.id === "openclaw"
      ) {
        // Creation can reach Kubernetes without returning a receipt or creating a Sandbox.
        await cleanupNativeWorkspace({ ...context, revision: context.revision }, sandbox);
      }
      const client = this.gatewayClientForNamespace(sandbox.namespaceName);
      const workspace = workspaceName(context.namespace);
      const selector = { name: sandbox.resourceName, workspace };
      // A stop, retire or delete records the Sandbox removed only once OpenShell confirms it.
      // GetSandbox and DeleteSandbox answer NOT_FOUND alike for a Sandbox that is gone and for
      // one this identity may not see (finding 1676), so an absent Sandbox counts as removed
      // only after GetWorkspace proves the identity still sees the Workspace and a second read
      // still finds none (finding 1692); a Sandbox the second read finds is deleted. A refusal
      // on any call fails with SANDBOX_GATEWAY_UNAUTHORIZED, so the worker fails the stop or
      // deletion with that code (a replay tries again) instead of recording a live Sandbox,
      // with its exposure and credentials, as gone. The read also spares a DeleteSandbox per
      // pass once the Sandbox is gone.
      const unconfirmed = `Sandbox ${sandbox.resourceName} cannot be confirmed removed`;
      const refused = gatewayIdentityRefusal(workspace, unconfirmed);
      const read = () => client.getSandbox(selector, context.signal);
      const present =
        (await refused(read)) ??
        (await confirmSandboxAbsent(
          client,
          workspace,
          context.signal,
          refused,
          () =>
            new OpenShellSandboxConfigurationFailure(
              `OpenShell reports no Workspace ${workspace}, so ${unconfirmed}.`,
            ),
          read,
        ));
      if (present !== undefined) {
        await refused(() => client.deleteSandbox(selector, context.signal));
      }
      await this.runtimeAudit?.unbind(context.revision);
      const harnessId = context.revision.harness.id;
      if (
        context.revision.harness.mode === "dedicated" &&
        (harnessId === "codex" || harnessId === "openclaw")
      ) {
        const provider = runtimeProviderName(context.revision.id);
        const existing = await refused(() =>
          client.getProvider(workspace, provider, context.signal),
        );
        if (existing !== undefined) {
          verifyRuntimeProvider(
            existing,
            provider,
            RUNTIME_PROFILE_IDS[harnessId],
            runtimeProviderLabels(context.namespace, context.revision),
          );
          await client.deleteProvider(workspace, provider, context.signal);
        }
      }
      const git = this.openShellGit;
      const revision = context.revision;
      if (git !== undefined && revision.repositoryCredentials !== undefined) {
        // cleanup() withdrew the route and the Sandbox is gone: nothing uses the revision's
        // Git provider, which would otherwise keep DeleteWorkspace refused (finding 2206).
        const attached = present?.spec?.providers;
        await refused(() =>
          git.removeProvider(
            revision,
            client,
            workspace,
            sandbox.resourceName,
            Array.isArray(attached) ? attached.filter((name) => typeof name === "string") : [],
            context.signal,
          ),
        );
      }
      return;
    }
    this.requireLegacyIntegration("clean up a Namespace");
    const namespace = namespaceName(context.namespace);
    const managedResources = this.options.gateway.namespaceGatewayResources;
    // Compute removes the backing namespace asynchronously after provider cleanup. Its
    // absence also removes tenant RBAC and proves this namespace-owned gateway is gone.
    if (managedResources !== undefined && !(await managedGatewayNamespaceExists(context))) {
      return;
    }
    const client = this.gatewayClientForNamespace(namespace);
    let gatewayAvailable = managedResources === undefined;
    if (
      managedResources !== undefined &&
      (await namespaceGatewayExists(context, this.options.gateway.readiness!.serviceName))
    ) {
      const pods = await kubernetes(context).list(
        "v1",
        "Pod",
        namespace,
        undefined,
        undefined,
        undefined,
        undefined,
        labelSelector(this.options.gateway.readiness!.podSelector),
      );
      context.signal.throwIfAborted();
      gatewayAvailable = pods.items.some((pod) => podReady(pod as ConfigurationRecord));
    }
    let workspace;
    if (gatewayAvailable) {
      try {
        workspace = await client.getWorkspace(workspaceName(context.namespace), context.signal);
      } catch (error) {
        context.signal.throwIfAborted();
        // A managed gateway and its state belong entirely to this Namespace. An unavailable
        // transport must not strand their teardown; authorization and provider refusals still fail.
        if (
          managedResources === undefined ||
          !(error instanceof OpenShellGatewayUnavailableError)
        ) {
          throw error;
        }
      }
    }
    if (workspace !== undefined) {
      // A prior delete can have reached TERMINATING before its response was lost.
      // Ownership remains the cleanup boundary, and DeleteWorkspace is idempotent.
      verifyWorkspaceOwnership(workspace, context.namespace);
      const providers = await client.listProviders(workspace.name, context.signal);
      for (const provider of providers) {
        if (
          Object.values(RUNTIME_PROFILE_IDS).some((id) => provider.type === id) &&
          provider.labels[OPENSHELL_MANAGED_BY_LABEL] === OPENSHELL_MANAGED_BY &&
          provider.labels[OPENSHELL_NAMESPACE_ID_LABEL] === context.namespace.id
        ) {
          await client.deleteProvider(workspace.name, provider.name, context.signal);
        }
      }
      // Revisions cleaned up before finding 2206's fix left their Git providers behind.
      await deleteOpenShellPreparedGitProviders(client, workspace.name, providers, context.signal);
      for (const profileId of Object.values(RUNTIME_PROFILE_IDS)) {
        await this.deleteRuntimeProfileIfUnused(client, workspace.name, profileId, context.signal);
      }
      await client.deleteWorkspace(workspace.name, context.signal);
      if ((await client.getWorkspace(workspace.name, context.signal)) !== undefined) {
        throw new SandboxNamespacePendingError();
      }
    }
    if (
      this.options.gateway.namespaceGatewayResources !== undefined &&
      !(await reconcileNamespaceGateway(
        context,
        [
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: { name: `${this.options.gateway.readiness!.serviceName}-jwt-keys` },
          },
          ...this.options.gateway.namespaceGatewayResources,
        ],
        true,
      ))
    ) {
      throw new SandboxNamespacePendingError();
    }
    if (this.operatorOwnedKubernetesResources) {
      return;
    }
    const resources = [
      ...(this.options.gateway.operatorWorkspaceResources ?? []),
      ...(this.options.gateway.networkPolicyResources ?? []),
    ];
    for (const resource of resources.reverse()) {
      try {
        await kubernetes(context).delete(resourceReference(resource, namespace));
      } catch (error) {
        if (!missingResource(error)) {
          throw error;
        }
      }
    }
  }

  /** Qualify declared credential-free artifact rules without I/O. */
  admitProtectedCodexArtifactPolicy(version: number): ProtectedCodexArtifactPolicyAdmission {
    const names = this.options.policy.codexArtifactRuleNames ?? [];
    if (
      !Number.isSafeInteger(version) ||
      version < 1 ||
      names.some((name) => {
        const matches = this.options.policy.networkPolicies.filter((rule) => rule.name === name);
        return (
          matches.length !== 1 ||
          matches[0]!.endpoints.some((endpoint) => endpoint.tls !== undefined)
        );
      })
    ) {
      throw new ConfigurationValidationError([
        {
          path: "/policy/codexArtifactRuleNames",
          code: "INVALID_VALUE",
          message:
            "Artifact declarations require uniquely named Installation rules and a valid policy version.",
        },
      ]);
    }
    const defaults = qualifyOpenShellCodexArtifactRules(
      networkPolicies(this.options) as OpenClawConfigurationDocument,
      names,
    );
    return immutableCopy({
      purpose: "protected-codex-artifacts",
      declaredRuleNames: names,
      snapshot: {
        driverId: this.id,
        implementation: this.implementation,
        version,
        defaults,
        additions: [],
      },
    });
  }

  admitRepositoryNetworkPolicy(
    policy: RepositoryNetworkPolicy,
    network: SandboxPolicySnapshot,
    scope?: SandboxNetworkPolicyScope,
  ): SandboxPolicySnapshot["defaults"] {
    if (this.options.integrationMode === "service" || this.stagedRepositoryPolicy) {
      if (
        Array.isArray(policy.grants) &&
        isDeepStrictEqual(
          network,
          this.admitNetworkPolicy(network.additions, network.version, undefined, scope),
        )
      ) {
        return network.defaults;
      }
      throw new SandboxNetworkPolicyConflictError(
        "OpenShell requires the admitted Sandbox defaults and Agent network additions.",
      );
    }
    if (
      !this.openShellGit ||
      !this.options.egress ||
      !Array.isArray(policy.grants) ||
      network.driverId !== this.id ||
      network.implementation !== this.implementation ||
      network.additions.length !== 0 ||
      !isDeepStrictEqual(
        network.defaults,
        this.admitProtectedCodexArtifactPolicy(network.version).snapshot.defaults,
      )
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "OpenShell requires a selected-repository policy and qualified protected defaults without Agent additions.",
      );
    }
    return network.defaults;
  }

  validateProtectedRepositoryNetworkPolicy(revision: Readonly<AgentRevision>): void {
    const snapshot = revision.sandboxPolicy;
    const policy = snapshot?.repositoryNetworkPolicy;
    const plan = revision.egressPlan;
    const auth = revision.harnessAuth;
    if (
      this.openShellGit === undefined ||
      snapshot === undefined ||
      policy === undefined ||
      (this.options.providers?.length ?? 0) !== 0 ||
      plan?.sandboxDriverId !== this.id ||
      revision.sandboxDriverId !== this.id ||
      auth.method !== "credential_source" ||
      !isDeepStrictEqual(plan.harnessCredentialSource, auth) ||
      !isDeepStrictEqual(revision.credentialSources, [
        {
          credentialGatewayId: auth.credentialGatewayId,
          sourceId: auth.sourceId,
          sourceType: auth.sourceType,
        },
      ]) ||
      plan.routes.length !== 0
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "Protected repository network policy requires its exact Harness credential source and no other egress routes.",
      );
    }
    this.admitRepositoryNetworkPolicy(policy, snapshot);
    this.openShellGit.validateRepositoryNetworkPolicy(revision);
  }

  private deploymentNetworkDefaults(version: number, consumer: string | null | undefined) {
    const defaults = networkPolicies(this.options);
    if (consumer === undefined || !this.options.policy.codexArtifactRuleNames?.length) {
      return defaults;
    }
    const { declaredRuleNames } = this.admitProtectedCodexArtifactPolicy(version);
    for (const name of declaredRuleNames) {
      const rule = defaults[name]!;
      const binaries = rule.binaries.filter(({ path }) => path === consumer);
      if (binaries.length === 0) {
        delete defaults[name];
      } else {
        defaults[name] = { ...rule, binaries };
      }
    }
    return defaults;
  }

  admitNetworkPolicy(
    additions: readonly SandboxNetworkGrant[],
    version: number,
    defaults?: SandboxPolicySnapshot["defaults"],
    scope?: SandboxNetworkPolicyScope,
  ): SandboxPolicySnapshot {
    const rules =
      defaults ?? this.deploymentNetworkDefaults(version, scope?.pluginArtifactConsumer);
    // First, so the named refusal answers even when another check below would also fail.
    if (scope?.repositoryCredentials === true) {
      const overlap = this.gitRouteOverlap(rules, additions);
      if (overlap !== undefined) {
        throw new SandboxNetworkPolicyConflictError(gitRouteOverlapMessage(overlap));
      }
    }
    requireConfiguration(SandboxNetworkPolicyConfiguration, { additions });
    try {
      openShellAgentNetworkRules(additions);
    } catch {
      throw new ConfigurationValidationError([
        {
          path: "/additions",
          code: "INVALID_VALUE",
          message: "OpenShell cannot represent these network grants.",
        },
      ]);
    }
    if (Object.keys(rules).some((name) => name.startsWith(AGENT_POLICY_PREFIX))) {
      throw new Error("Default policy uses a reserved Agent policy name.");
    }
    return immutableCopy({
      driverId: this.id,
      implementation: this.implementation,
      version,
      defaults: rules as OpenClawConfigurationDocument,
      additions,
    });
  }

  /**
   * With the OpenShell Git route, github.com and its subdomains are reachable only through its
   * middleware, which authorizes, audits and denies each request. A rule beside it would skip
   * all three, on any port (findings 2144, 2148), and so could an IP-address host (2145). Names the first
   * such rule: an Agent network grant, then a default policy. The Driver's own policies are
   * checked at construction (2131).
   */
  private gitRouteOverlap(
    defaults: Readonly<Record<string, unknown>>,
    additions: readonly SandboxNetworkGrant[],
  ): OpenShellGitPolicyOverlap | undefined {
    return this.openShellGit?.overlappingPolicy([
      ...additions.map((grant) => ({
        name: `network grant ${grant.id}`,
        endpoints: [{ host: grant.host }],
      })),
      ...Object.entries(defaults).map(([name, rule]) => {
        const endpoints = asRecord(rule)?.endpoints;
        return {
          name: `sandbox network policy ${name}`,
          endpoints: (Array.isArray(endpoints) ? endpoints : []).map((endpoint) => ({
            host: String(asRecord(endpoint)?.host ?? ""),
          })),
        };
      }),
    ]);
  }

  private async policyTarget(context: SandboxLogContext) {
    this.requireLegacyIntegration("read or apply an Agent network policy");
    if (
      context.revision.namespaceId !== context.namespace.id ||
      context.revision.sandboxDriverId !== this.id
    ) {
      throw new Error("Invalid policy revision scope.");
    }
    const ref = this.sandboxRef(context);
    const client = this.gatewayClientForNamespace(ref.namespaceName);
    const request = { sandbox: ref.resourceName, workspace: workspaceName(context.namespace) };
    const sandbox = await client.getSandbox(
      { name: request.sandbox, workspace: request.workspace },
      context.signal,
    );
    if (
      sandbox === undefined ||
      sandbox.name !== request.sandbox ||
      sandbox.workspace !== request.workspace ||
      sandbox.annotations["openclaw.dev/namespace-id"] !== context.namespace.id ||
      sandbox.annotations["openclaw.dev/agent-id"] !== context.revision.agentId ||
      sandbox.annotations["openclaw.dev/revision-id"] !== context.revision.id ||
      sandbox.resourceVersion === undefined
    ) {
      throw new Error("The Sandbox is unavailable or has different ownership.");
    }
    return { client, request, sandbox };
  }

  /** Apply the staged binding's reducing policy and confirm the effective route is absent. */
  async withdrawStagedCredentialRoute(
    context: SandboxLogContext,
    sandboxId: string,
    bindingRef: string,
  ): Promise<void> {
    const snapshot = context.revision.sandboxPolicy;
    const deployment = context.revision.credentialDeployment;
    const binding = deployment?.bindings.find((candidate) => candidate.bindingRef === bindingRef);
    if (
      !sandboxId ||
      !bindingRef ||
      !snapshot ||
      snapshot.driverId !== this.id ||
      snapshot.implementation !== this.implementation ||
      context.revision.executionAdmission.version !== 8 ||
      context.revision.executionAdmission.mode !== "standalone" ||
      deployment?.proxyDriverId !== this.id ||
      !binding
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "The staged credential route does not match the admitted binding.",
      );
    }
    const compiled = compileOpenShellCredentialPolicy(
      deployment,
      undefined,
      this.nativeSourceOwner,
    );
    const routes = compiled.credentialRoutes;
    const httpDestinations = [...routes, ...compiled.publicRoutes];
    const selected = routes.filter((route) => route.binding.bindingRef === bindingRef);
    if (selected.length === 0) {
      throw new OpenShellSandboxConfigurationFailure("The staged credential binding has no route.");
    }
    const { client, request, sandbox } = await this.policyTarget(context);
    if (sandbox.id !== sandboxId) {
      throw new OpenShellSandboxConfigurationFailure(
        "The staged credential route belongs to a different Sandbox.",
      );
    }
    if (!client.getPolicyStatus || !client.updatePolicy || !client.getSandboxConfig) {
      throw new DependencyUnavailableError("The staged Sandbox policy cannot be reduced.");
    }
    const baseline = await this.networkPolicyBaseline(
      client,
      request,
      sandbox,
      context.revision,
      context.signal,
    );
    const admitted = stagedCredentialPolicies(
      baseline,
      context.revision,
      snapshot,
      undefined,
      this.nativeSourceOwner,
      { allowRetainedOverlap: true },
    ).admitted;
    const admittedNetworks = asRecord(admitted.network_policies);
    const current = await client.getPolicyStatus(request, context.signal);
    const currentNetworks = asRecord(asRecord(current.policy)?.network_policies);
    if (!admittedNetworks || !currentNetworks) {
      throw new SandboxNetworkPolicyConflictError(
        "The current staged Sandbox policy is unavailable.",
      );
    }
    if (current.state !== "POLICY_STATUS_LOADED" || current.activeVersion !== current.version) {
      throw new DependencyUnavailableError("The current staged Sandbox policy is not loaded.");
    }
    const removable = new Map<
      string,
      {
        readonly bindingRef: string;
        readonly renameable: boolean;
        readonly value: Record<string, unknown>;
      }
    >();
    for (const [name, value] of Object.entries(admittedNetworks)) {
      const rule = asRecord(value);
      const endpoints = rule?.endpoints;
      if (!rule || !Array.isArray(endpoints) || endpoints.length !== 1) {
        continue;
      }
      const provider = asRecord(asRecord(endpoints[0])?.credential_binding)?.provider;
      const route = routes.find(
        (candidate) =>
          candidate.provider === provider &&
          candidate.endpointPath === asRecord(endpoints[0])?.path &&
          candidate.host === asRecord(endpoints[0])?.host &&
          sameOpenShellPolicy(rule.binaries, [{ path: candidate.binary }]) &&
          sameOpenShellPolicy(asRecord(endpoints[0])?.ports, [candidate.port]),
      );
      if (route) {
        removable.set(name, {
          bindingRef: route.binding.bindingRef,
          renameable:
            route.binding.consumer.kind === "model" ||
            route.binding.consumer.kind === "credential_source",
          value: rule,
        });
      }
    }
    if (
      removable.size !== routes.length ||
      [...removable.values()].filter(({ bindingRef: ref }) => ref === bindingRef).length !==
        selected.length
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "The admitted staged credential routes differ from the revision.",
      );
    }
    // Live Agent policy edits can rename a model or direct credential rule between
    // `oce-agent-<grantId>` and `oce-staged-http-<hash>` without altering its binaries, endpoint,
    // rules, or provider binding. Match current credential rules 1-to-1 by exact rule content and
    // remove their current names so live edits cannot block subsequent credential withdrawal.
    const currentRemovable = new Map<string, string>();
    const matchedAdmittedRemovable = new Map<string, string>();
    for (const [currentName, currentValue] of Object.entries(currentNetworks)) {
      for (const [admittedName, entry] of removable.entries()) {
        if (matchedAdmittedRemovable.has(admittedName)) {
          continue;
        }
        const nameAllowed =
          currentName === admittedName ||
          (entry.renameable &&
            (currentName.startsWith(OPEN_SHELL_STAGED_HTTP_RULE_PREFIX) ||
              currentName.startsWith(AGENT_POLICY_PREFIX)));
        if (
          nameAllowed &&
          sameOpenShellPolicy({ ...entry.value, name: currentName }, currentValue)
        ) {
          currentRemovable.set(currentName, entry.bindingRef);
          matchedAdmittedRemovable.set(admittedName, currentName);
          break;
        }
      }
    }
    // Classify current Agent L4 additions from current rule content and current credential
    // matches (not admitted rule names), because a live edit can reuse an original grant ID
    // (such as `oce-agent-model`) for a disjoint L4 destination while moving the preserved
    // credential rule to `oce-staged-http-*`.
    const isAdmittedAgentAddition = (name: string, value: unknown): boolean =>
      !removable.has(name) && isCredentialFreeAgentL4Rule(name, value);
    const isCurrentAgentAddition = (name: string, value: unknown): boolean =>
      !currentRemovable.has(name) &&
      isCredentialFreeAgentL4Rule(name, value) &&
      !httpDestinations.some((route) => openShellNetworkRouteMayOverlap({ [name]: value }, route));
    const retainedEntries: [string, unknown][] = [];
    for (const [admittedName, admittedValue] of Object.entries(admittedNetworks)) {
      if (removable.has(admittedName)) {
        const currentName = matchedAdmittedRemovable.get(admittedName);
        if (currentName !== undefined) {
          retainedEntries.push([currentName, currentNetworks[currentName]]);
        }
        continue;
      }
      if (isAdmittedAgentAddition(admittedName, admittedValue)) {
        if (
          Object.hasOwn(currentNetworks, admittedName) &&
          (isCurrentAgentAddition(admittedName, currentNetworks[admittedName]) ||
            (!currentRemovable.has(admittedName) &&
              sameOpenShellPolicy(currentNetworks[admittedName], admittedValue)))
        ) {
          retainedEntries.push([admittedName, currentNetworks[admittedName]]);
        }
        continue;
      }
      if (!Object.hasOwn(currentNetworks, admittedName)) {
        throw new SandboxNetworkPolicyConflictError(
          "The current Sandbox policy differs from the admitted credential routes.",
        );
      }
      retainedEntries.push([admittedName, admittedValue]);
    }
    const retainedNames = new Set(retainedEntries.map(([name]) => name));
    for (const [currentName, currentValue] of Object.entries(currentNetworks)) {
      if (!retainedNames.has(currentName) && isCurrentAgentAddition(currentName, currentValue)) {
        retainedEntries.push([currentName, currentValue]);
      }
    }
    const retained = Object.fromEntries(retainedEntries);
    if (!sameOpenShellPolicy(current.policy, { ...admitted, network_policies: retained })) {
      throw new SandboxNetworkPolicyConflictError(
        "The current Sandbox policy differs from the admitted credential routes.",
      );
    }
    const overlapsSelected = (networks: Record<string, unknown>) =>
      selected.some((route) =>
        openShellNetworkRouteMayOverlap(
          openShellNetworksOverlappingCredentialPath(networks, route.path),
          route,
        ),
      );
    // Previously admitted revisions can carry a pre-upgrade credential-free L4 addition (such as a
    // wildcard host rule) that overlaps the withdrawn route. Remove only exact admitted L4 rules
    // that overlap the selected route so verified withdrawal and retirement succeed without
    // permitting tampered or non-addition rules.
    const isRetainedOverlappingAddition = (name: string, value: unknown): boolean =>
      Object.hasOwn(admittedNetworks, name) &&
      isAdmittedAgentAddition(name, admittedNetworks[name]) &&
      sameOpenShellPolicy(value, admittedNetworks[name]) &&
      overlapsSelected({ [name]: value });
    const reduced = {
      ...admitted,
      network_policies: Object.fromEntries(
        Object.entries(currentNetworks).filter(
          ([name, value]) =>
            currentRemovable.get(name) !== bindingRef &&
            !isRetainedOverlappingAddition(name, value),
        ),
      ),
    };
    if (overlapsSelected(reduced.network_policies)) {
      throw new SandboxNetworkPolicyConflictError(
        "The reduced Sandbox policy still permits the selected credential path.",
      );
    }
    if (!sameOpenShellPolicy(current.policy, reduced)) {
      if (!sandbox.resourceVersion) {
        throw new DependencyUnavailableError("The staged Sandbox resource version is unavailable.");
      }
      await client.updatePolicy(
        {
          ...request,
          policy: reduced,
          expectedResourceVersion: sandbox.resourceVersion,
          requestId: randomUUID(),
        },
        context.signal,
      );
    }
    const observed = await client.getPolicyStatus(request, context.signal);
    if (
      observed.state !== "POLICY_STATUS_LOADED" ||
      observed.activeVersion !== observed.version ||
      !sameOpenShellPolicy(observed.policy, reduced)
    ) {
      throw new DependencyUnavailableError("The reduced Sandbox policy is not loaded.");
    }
    const effective = await client.getSandboxConfig(
      request.workspace,
      request.sandbox,
      context.signal,
    );
    const effectiveNetworks = asRecord(asRecord(effective.policy)?.network_policies);
    if (
      effective.workspace !== request.workspace ||
      effective.configuration_admitted !== true ||
      effective.configuration_error ||
      effective.version !== observed.version ||
      !effectiveNetworks ||
      overlapsSelected(effectiveNetworks)
    ) {
      throw new DependencyUnavailableError("The effective reduced Sandbox policy is unconfirmed.");
    }
  }

  async observeNetworkPolicy(
    context: SandboxLogContext,
    snapshot: SandboxPolicySnapshot,
  ): Promise<SandboxPolicyObservation> {
    if (snapshot.driverId !== this.id || snapshot.implementation !== this.implementation) {
      throw new Error("Unsupported policy snapshot.");
    }
    const { client, request, sandbox } = await this.policyTarget(context);
    if (client.getPolicyStatus === undefined) {
      throw new Error("Policy status is unavailable.");
    }
    const baseline = await this.networkPolicyBaseline(
      client,
      request,
      sandbox,
      context.revision,
      context.signal,
    );
    const staged =
      context.revision.executionAdmission.mode === "standalone" &&
      context.revision.credentialDeployment !== undefined;
    const attached = staged
      ? stagedAttachedBindings(context.revision, sandbox, this.nativeSourceOwner)
      : undefined;
    const isRetainedRevisionSnapshot =
      context.revision.sandboxPolicy !== undefined &&
      isDeepStrictEqual(snapshot, context.revision.sandboxPolicy);
    let candidate = attached
      ? stagedCredentialPolicies(
          baseline,
          context.revision,
          snapshot,
          attached.activeBindingRefs,
          this.nativeSourceOwner,
          { allowRetainedOverlap: isRetainedRevisionSnapshot },
        ).admitted
      : openShellPolicyCandidate(baseline, snapshot);
    if (
      attached &&
      context.revision.credentialDeployment!.bindings.some(
        ({ consumer, bindingRef }) =>
          consumer.kind === "repository" && attached.activeBindingRefs.has(bindingRef),
      )
    ) {
      const routes = compileOpenShellCredentialPolicy(
        context.revision.credentialDeployment!,
        snapshot.defaults,
        this.nativeSourceOwner,
      ).credentialRoutes.filter(({ binding }) =>
        attached.activeBindingRefs.has(binding.bindingRef),
      );
      candidate = openShellRepositoryDeploymentPolicy(
        context.revision,
        baseline,
        narrowOpenShellRepositoryRoutes(context.revision, routes),
        this.nativeSourceOwner,
        { allowRetainedOverlap: isRetainedRevisionSnapshot },
      ).combined;
    }
    const status = await client.getPolicyStatus(request, context.signal);
    const matches =
      (attached === undefined || attached.modelsAttached) &&
      sameOpenShellPolicy(status.policy, candidate);
    const state =
      status.state === "POLICY_STATUS_LOADED" && status.activeVersion === status.version
        ? "applied"
        : status.state === "POLICY_STATUS_FAILED" || status.state === "POLICY_STATUS_SUPERSEDED"
          ? "failed"
          : "pending";
    return {
      resourceVersion: sandbox.resourceVersion!,
      policyVersion: String(status.version),
      state,
      matches,
    };
  }

  async applyNetworkPolicy(
    context: SandboxLogContext,
    input: {
      readonly snapshot: SandboxPolicySnapshot;
      readonly expectedProviderVersion: string;
      readonly operationId: string;
    },
  ): Promise<void> {
    if (
      input.snapshot.driverId !== this.id ||
      input.snapshot.implementation !== this.implementation
    ) {
      throw new Error("Live policy application is unsupported.");
    }
    if (
      context.revision.sandboxPolicy?.repositoryNetworkPolicy !== undefined ||
      input.snapshot.repositoryNetworkPolicy !== undefined ||
      context.revision.credentialDeployment?.bindings.some(
        ({ consumer }) => consumer.kind === "repository",
      )
    ) {
      throw new Error("Deploy a new revision to change repository network policy.");
    }
    // Backstop for the admission check (finding 2144): never add a Git route bypass live.
    const overlap =
      context.revision.repositoryCredentials === undefined
        ? undefined
        : this.gitRouteOverlap(input.snapshot.defaults, input.snapshot.additions);
    if (overlap !== undefined) {
      throw new SandboxNetworkPolicyConflictError(gitRouteOverlapMessage(overlap));
    }
    if (context.revision.executionAdmission.mode === "protected") {
      throw new Error("Live policy application is unavailable for protected execution.");
    }
    const { client, request, sandbox } = await this.policyTarget(context);
    if (client.updatePolicy === undefined) {
      throw new Error("Live policy application is unsupported.");
    }
    const baseline = await this.networkPolicyBaseline(
      client,
      request,
      sandbox,
      context.revision,
      context.signal,
    );
    const staged =
      context.revision.executionAdmission.mode === "standalone" &&
      context.revision.credentialDeployment !== undefined;
    const attached = staged
      ? stagedAttachedBindings(context.revision, sandbox, this.nativeSourceOwner)
      : undefined;
    if (attached && !attached.modelsAttached) {
      throw new OpenShellSandboxConfigurationFailure("A required staged model Provider is absent.");
    }
    const candidate = attached
      ? stagedCredentialPolicies(
          baseline,
          context.revision,
          input.snapshot,
          attached.activeBindingRefs,
          this.nativeSourceOwner,
        ).admitted
      : openShellPolicyCandidate(baseline, input.snapshot);
    const plugin = googleRequestPolicyFromSandbox(baseline);
    if (plugin) {
      assertPluginRequestPolicy(candidate, plugin);
    } else {
      const binding = managedCredentialBinding(
        context.revision.plugins?.plugins,
        managedGoogleInstall,
      );
      if (
        binding &&
        Array.isArray(sandbox.spec?.providers) &&
        sandbox.spec.providers.includes(openShellProviderName(binding.sourceId))
      ) {
        throw new SandboxNetworkPolicyConflictError(
          "The attached Google account requires its admitted request guard.",
        );
      }
    }
    const baselineRules = asRecord(baseline.network_policies);
    for (const install of managedMcpInstalls) {
      const binding = managedMcpCredentialBinding(context.revision.plugins?.plugins, install);
      const expected = managedMcpNetwork(install, binding?.toolNames ?? []);
      if (sameOpenShellPolicy(baselineRules?.[expected.name], expected)) {
        assertNoManagedMcpRouteOverlap(candidate.network_policies, install, [expected.name]);
      } else if (
        binding &&
        Array.isArray(sandbox.spec?.providers) &&
        sandbox.spec.providers.includes(openShellProviderName(binding.sourceId))
      ) {
        throw new SandboxNetworkPolicyConflictError(
          "The managed MCP route differs from the admitted revision.",
        );
      }
    }
    await client.updatePolicy(
      {
        ...request,
        policy: candidate,
        expectedResourceVersion: input.expectedProviderVersion,
        requestId:
          staged && input.operationId === context.revision.id
            ? gatewayRequestUuid(
                `openclaw.dev/openshell-staged-policy/v1\0${revisionUuid(input.operationId)}\0${input.expectedProviderVersion}`,
              )
            : input.operationId,
      },
      context.signal,
    );
  }

  protected async networkPolicyBaseline(
    _client: OpenShellGatewayClient,
    _request: { readonly workspace: string; readonly sandbox: string },
    sandbox: OpenShellSandboxResponse,
    _revision: Readonly<AgentRevision>,
    _signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>> {
    const baseline = asRecord(sandbox.spec?.policy);
    if (baseline === undefined) {
      throw new Error("Missing policy baseline.");
    }
    return baseline;
  }

  async readPolicyRecommendations(
    context: SandboxLogContext,
    limit: number,
  ): Promise<SandboxPolicyRecommendations> {
    const { client, request } = await this.policyTarget(context);
    if (
      client.getPolicyDrafts === undefined ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 32
    ) {
      throw new Error("Policy recommendations are unavailable.");
    }
    const drafts = await client.getPolicyDrafts(request, context.signal);
    const chunks = drafts.chunks;
    const recommendations: SandboxPolicyRecommendation[] = [];
    let omitted = false;
    for (const chunk of chunks) {
      const rule = asRecord(chunk.proposed_rule);
      const binaries = rule?.binaries;
      const endpoints = rule?.endpoints;
      // Only lossless, binary-scoped L4 suggestions fit this contract. Never broaden a richer rule.
      if (
        !Array.isArray(binaries) ||
        binaries.length !== 1 ||
        !Array.isArray(endpoints) ||
        endpoints.length !== 1 ||
        typeof chunk.id !== "string" ||
        !["pending", "approved", "rejected"].includes(String(chunk.status))
      ) {
        omitted = true;
        continue;
      }
      const endpoint = asRecord(endpoints[0]);
      const binary = asRecord(binaries[0])?.path;
      const ports = endpoint?.ports ?? (endpoint?.port ? [endpoint.port] : []);
      if (
        typeof binary !== "string" ||
        typeof endpoint?.host !== "string" ||
        !Array.isArray(ports) ||
        ports.length === 0 ||
        ports.length > 16 ||
        ![undefined, "", "tcp"].includes(endpoint.protocol as string | undefined) ||
        (endpoint.path !== undefined && endpoint.path !== "")
      ) {
        omitted = true;
        continue;
      }
      const representable = new Set([
        "host",
        "port",
        "ports",
        "protocol",
        "tls",
        "enforcement",
        "advisor_proposed",
      ]);
      const hasRestrictions = Object.entries(endpoint).some(([key, value]) => {
        if (representable.has(key) || key.startsWith("_")) {
          return false;
        }
        if (Array.isArray(value)) {
          return value.length > 0;
        }
        return (
          value !== undefined &&
          value !== null &&
          value !== "" &&
          value !== false &&
          value !== 0 &&
          (typeof value !== "object" || Object.keys(value).length > 0)
        );
      });
      if (
        hasRestrictions ||
        ![undefined, "", "NETWORK_TLS_MODE_SKIP"].includes(endpoint.tls as string | undefined) ||
        ![
          undefined,
          "",
          "NETWORK_ENFORCEMENT_MODE_UNSPECIFIED",
          "NETWORK_ENFORCEMENT_MODE_ENFORCE",
        ].includes(endpoint.enforcement as string | undefined)
      ) {
        omitted = true;
        continue;
      }
      const grant = {
        id: `suggestion-${chunk.id}`,
        binary,
        host: endpoint.host,
        ports: ports.map((port) => ({ from: Number(port), to: Number(port) })),
      };
      try {
        openShellAgentNetworkRules([grant]);
      } catch {
        omitted = true;
        continue;
      }
      if (recommendations.length === limit) {
        omitted = true;
        break;
      }
      recommendations.push({
        id: chunk.id,
        status: chunk.status as SandboxPolicyRecommendation["status"],
        grant,
        ...(Number.isSafeInteger(chunk.hit_count) && Number(chunk.hit_count) >= 0
          ? { observations: Number(chunk.hit_count) }
          : {}),
      });
    }
    return { recommendations, truncated: omitted, providerVersion: drafts.version };
  }

  async readSandboxLogs(
    context: SandboxLogContext,
    request: SandboxLogRequest,
  ): Promise<SandboxLogChunk> {
    this.requireLegacyIntegration("read Sandbox logs");
    if (
      context.revision.namespaceId !== context.namespace.id ||
      context.revision.sandboxDriverId !== this.id
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to read a Sandbox outside its selected AgentRevision and Namespace.",
      );
    }
    const sandbox = this.sandboxRef(context);
    const reader = openShellSandboxLogReader(this.gatewayClientForNamespace(sandbox.namespaceName));
    let response;
    try {
      response = await reader.getSandboxLogs(
        {
          workspace: workspaceName(context.namespace),
          sandbox: sandbox.resourceName,
          lines: request.lines,
          ...(request.sinceTime === undefined ? {} : { sinceTime: request.sinceTime }),
        },
        context.signal,
      );
    } catch (error) {
      const code = asRecord(error)?.code;
      // NOT_FOUND: the Sandbox is not provisioned (yet) or was removed, or OCC's identity
      // is not a member of its Workspace (OpenShell conceals the Sandbox then). Neither
      // means "no lines", and the two cannot be told apart.
      if (code === GRPC_NOT_FOUND) {
        throw new RuntimeLogsSandboxNotFoundError();
      }
      // The OCC identity lacks `sandbox:read` or the Workspace role `user`.
      if (code === GRPC_PERMISSION_DENIED || code === GRPC_UNAUTHENTICATED) {
        throw new RuntimeLogsForbiddenByClusterError();
      }
      throw error;
    }
    return Object.freeze({
      sandbox: sandbox.resourceName,
      observedAt: new Date().toISOString(),
      lines: openShellLogDecisions(response.lines),
      bufferTotal: response.bufferTotal,
    });
  }

  /**
   * Reads the dedicated revision's own Sandbox record without touching it. Only the
   * gateway's lifecycle phase and restart state are used; the Harness transport is not
   * contacted. A Sandbox hidden from this identity reads `lost` (`SANDBOX_MISSING`, finding
   * 1676): an observation, not a removal, and no controller path acts on it today.
   */
  async observeHarness(context: SandboxLogContext): Promise<SandboxHarnessObservation> {
    this.requireLegacyIntegration("observe a Harness");
    if (
      context.revision.namespaceId !== context.namespace.id ||
      context.revision.sandboxDriverId !== this.id ||
      context.revision.harness.mode !== "dedicated"
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to observe a Sandbox outside its selected dedicated AgentRevision and Namespace.",
      );
    }
    const sandbox = this.sandboxRef(context);
    // Only the phase, the restart state and the ownership annotation of the record are used.
    const existing = await openShellSandboxObserver(
      this.gatewayClientForNamespace(sandbox.namespaceName),
    ).getSandbox(
      { name: sandbox.resourceName, workspace: workspaceName(context.namespace) },
      context.signal,
    );
    if (
      existing !== undefined &&
      existing.annotations["openclaw.dev/revision-id"] !== context.revision.id
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        `Refusing OpenShell Sandbox ${sandbox.resourceName} without exact AgentRevision ownership.`,
      );
    }
    return harnessObservation(existing);
  }

  /**
   * The revision's supervisor Pod opens its workspace-node connection. OpenShell labels that
   * Pod with the Sandbox's gateway-minted ID (`sandbox_runtime.rs` `control_labels`), a UUID
   * distinct from the Sandbox name, so the ID is read from the gateway's own record. A Sandbox
   * hidden from this identity (finding 1676) contributes no peer: the Gateway then admits its
   * node connection from nowhere, which is restrictive, not a removal.
   */
  async workspaceNodePeerLabels(
    context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
  ): Promise<Readonly<Record<string, string>> | undefined> {
    this.requireLegacyIntegration("resolve a workspace-node peer");
    if (
      context.revision.namespaceId !== context.namespace.id ||
      context.revision.sandboxDriverId !== this.id ||
      context.revision.harness.mode !== "dedicated"
    ) {
      throw new OpenShellSandboxConfigurationFailure(
        "Refusing to resolve a workspace-node peer outside its selected dedicated AgentRevision and Namespace.",
      );
    }
    const sandbox = this.sandboxRef(context);
    const existing = await openShellSandboxObserver(
      this.gatewayClientForNamespace(sandbox.namespaceName),
    ).getSandbox(
      { name: sandbox.resourceName, workspace: workspaceName(context.namespace) },
      context.signal,
    );
    if (existing === undefined) {
      return undefined;
    }
    if (existing.annotations["openclaw.dev/revision-id"] !== context.revision.id) {
      throw new OpenShellSandboxConfigurationFailure(
        `Refusing OpenShell Sandbox ${sandbox.resourceName} without exact AgentRevision ownership.`,
      );
    }
    if (existing.id === undefined || !KUBERNETES_LABEL_VALUE.test(existing.id)) {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell Sandbox ${sandbox.resourceName} has no ID usable as a supervisor Pod label.`,
      );
    }
    return Object.freeze({
      [OPENSHELL_SANDBOX_ID_LABEL]: existing.id,
      [OPENSHELL_BOUNDARY_ROLE_LABEL]: "supervisor",
    });
  }

  close(): void {
    this.backend.client.close();
  }

  protected gatewayClientForNamespace(namespace: string): OpenShellGatewayClient {
    return this.backend.client.clientForNamespace(namespace);
  }

  private async ensureRuntimeProfile(
    client: OpenShellGatewayClient,
    workspace: string,
    profile: OpenShellProviderProfile,
    signal: AbortSignal,
  ): Promise<void> {
    let existing = await client.getProviderProfile(workspace, profile.id, signal);
    if (existing === undefined) {
      try {
        await client.importProviderProfile(workspace, profile, signal);
        return;
      } catch (error) {
        // Concurrent revisions share the Namespace profile. Adopt the winner only if it
        // materialized; otherwise preserve the original import failure.
        existing = await client.getProviderProfile(workspace, profile.id, signal);
        if (existing === undefined) {
          throw error;
        }
      }
    }
    if (!isManagedRuntimeProfile(existing)) {
      throw new OpenShellSandboxConfigurationFailure(
        `Refusing unmanaged OpenShell provider profile ${profile.id}.`,
      );
    }
    if (
      existing.annotations[RUNTIME_PROFILE_MANAGED_ANNOTATION] !==
      profile.annotations[RUNTIME_PROFILE_MANAGED_ANNOTATION]
    ) {
      try {
        await client.updateProviderProfile(workspace, profile, existing.resourceVersion, signal);
      } catch (error) {
        const refreshed = await client.getProviderProfile(workspace, profile.id, signal);
        if (
          refreshed?.annotations[RUNTIME_PROFILE_MANAGED_ANNOTATION] !==
          profile.annotations[RUNTIME_PROFILE_MANAGED_ANNOTATION]
        ) {
          throw error;
        }
      }
    }
  }

  protected async ensureRuntimeProvider(
    client: OpenShellGatewayClient,
    workspace: string,
    context: SandboxHarnessContext,
    profileId: string,
    config: Readonly<Record<string, string>>,
    credentials: Readonly<Record<string, string>>,
    credentialExpirationTimes: Readonly<Record<string, string>>,
  ): Promise<{ readonly name: string; readonly created: boolean }> {
    const name = runtimeProviderName(context.revision.id);
    const expectedLabels = runtimeProviderLabels(context.namespace, context.revision);
    let provider = await client.getProvider(workspace, name, context.signal);
    let created = false;
    if (provider === undefined) {
      try {
        provider = await client.createProvider(
          {
            workspace,
            name,
            type: profileId,
            labels: expectedLabels,
            credentials,
            credentialExpirationTimes,
            config,
          },
          context.signal,
        );
        created = true;
      } catch (error) {
        if (!(error instanceof OpenShellProviderAlreadyExistsError)) {
          throw error;
        }
        provider = await client.getProvider(workspace, name, context.signal);
        if (provider === undefined) {
          throw new OpenShellSandboxConfigurationFailure(
            `OpenShell provider ${name} disappeared during creation.`,
          );
        }
      }
    }
    const setupUpdate = runtimeProviderSetupUpdate(
      provider,
      name,
      profileId,
      expectedLabels,
      config,
    );
    if (setupUpdate !== undefined) {
      provider = await client.updateProviderConfig(
        workspace,
        name,
        setupUpdate,
        provider.resourceVersion,
        context.signal,
      );
    }
    verifyRuntimeProvider(provider, name, profileId, expectedLabels, config);
    return Object.freeze({ name, created });
  }

  protected async deleteRuntimeProfileIfUnused(
    client: OpenShellGatewayClient,
    workspace: string,
    profileId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const providers = await client.listProviders(workspace, signal);
    if (providers.some((provider) => provider.type === profileId)) {
      return;
    }
    const profile = await client.getProviderProfile(workspace, profileId, signal);
    if (profile === undefined) {
      return;
    }
    if (!isManagedRuntimeProfile(profile)) {
      throw new OpenShellSandboxConfigurationFailure(
        `Refusing to delete unmanaged OpenShell provider profile ${profileId}.`,
      );
    }
    await client.deleteProviderProfile(workspace, profileId, signal);
  }

  protected requireLegacyIntegration(operation: string): void {
    if (this.options.integrationMode === "service") {
      throw new OpenShellSandboxConfigurationFailure(
        `OpenShell service integration requires the service Sandbox implementation; cannot ${operation}.`,
      );
    }
  }

  harnessResource(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef {
    return this.sandboxRef(context);
  }

  protected sandboxRef(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef {
    const prefix = this.options.sandboxNamePrefix ?? DEFAULT_SANDBOX_NAME_PREFIX;
    const hashLength = OPENSHELL_MAX_SANDBOX_NAME_LENGTH - prefix.length - 1;
    return Object.freeze({
      namespaceName: namespaceName(context.namespace),
      resourceName: `${prefix}-${sha256Hex(context.revision.id, hashLength)}`,
      agentId: context.revision.agentId,
      revisionId: context.revision.id,
    });
  }
}
