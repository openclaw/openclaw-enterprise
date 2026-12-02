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
import { randomUUID } from "node:crypto";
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
  openShellEgressConfiguration,
  type OpenShellProxyOptions,
} from "../../egress-proxy/openshell.ts";
import { openShellExpectedProviderRule } from "../../egress-proxy/openshell-repository-policy-readback.ts";
import {
  ConfigurationValidationError,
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
  sha256Hex,
} from "@openclaw-enterprise/utils";
import { KubernetesObjectApi } from "@kubernetes/client-node";
import {
  ActivationFailedError,
  ActivationPendingError,
  ConfigurationHarnessError,
  configurationSettingMessage,
  DependencyUnavailableError,
  RuntimeLogsForbiddenByClusterError,
  RuntimeLogsSandboxNotFoundError,
  SandboxNetworkPolicyConflictError,
  SandboxRevisionUnsupportedError,
  SandboxRepositoryRecipientUnverifiedError,
  SandboxWorkspaceSetupRefusedError,
  TransientDependencyError,
} from "@openclaw-enterprise/occ";
import { isDeepStrictEqual } from "node:util";
import type {
  AgentRevision,
  CredentialDeploymentTarget,
  CredentialProjection,
  EgressInstallation,
  ProxyPlan,
  Backend,
  HarnessWorkloadRequirements,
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
  toProtobufStruct,
} from "../../../backends/openshell/gateway-client.ts";
import { OpenShellServiceTransportError } from "../../../backends/openshell/service-transport.ts";
import {
  CODEX_SHELL_DIRECT_PLACEHOLDERS_ENVIRONMENT,
  RUNTIME_WRAPPER_COMMAND,
} from "../../compute/kubernetes/runtime-entrypoints.ts";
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

export interface OpenShellSandboxDriverOptions {
  readonly egress?: OpenShellProxyOptions;
  /** The OpenShell Backend owns the gateway connection. */
  readonly gateway: {
    /** Exact HTTPS endpoint of the registered OCE request guard. */
    readonly managedPluginMiddleware?: string;
  };
  readonly kubernetes: {
    readonly serviceAccount: { readonly mode: "gatewayConfigured" };
    readonly sandboxDataMount: {
      readonly subPath: string;
      readonly mountPath: string;
      readonly readOnly: boolean;
    };
    readonly agentResources?: ConfigurationRecord;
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
  readonly logLevel?: string;
  readonly providers?: readonly string[];
}

export interface OpenShellSandboxDriverSelection {
  readonly openShellGit?: OpenShellGitRuntime;
  readonly id?: string;
  readonly implementation?: string;
  readonly backend: Backend<OpenShellGateway>;
}

const GRPC_NOT_FOUND = 5;
const GRPC_PERMISSION_DENIED = 7;
const GRPC_UNAUTHENTICATED = 16;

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
const OPENSHELL_RUNTIME_ROOT = "/sandbox/.openclaw-runtime";
const OPENSHELL_HOME = `${OPENSHELL_RUNTIME_ROOT}/home`;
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
const MAX_PROVIDER_FILE_BYTES = 65_536;
const MAX_PROVIDER_FILES_BYTES = 262_144;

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

function kubernetes(context: SandboxNamespaceContext): KubernetesObjectApi {
  if (!(context.kubernetes instanceof KubernetesObjectApi)) {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell requires the Compute Driver's native Kubernetes object client.",
    );
  }
  return context.kubernetes;
}

interface OpenShellWorkspaceLink {
  readonly path: string;
  readonly target: string;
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

const FILESYSTEM_PATH_RULE =
  "Use an absolute path that is not the filesystem root and has no .. segment.";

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

function agentResourceMaps(options: OpenShellSandboxDriverOptions) {
  const configured = options.kubernetes.agentResources;
  return {
    requests: asRecord(configured?.requests) ?? {},
    limits: asRecord(configured?.limits) ?? {},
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
  validateAgentResources(agentResourceMaps(options), "/kubernetes/agentResources", details);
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

interface OpenShellHarnessLayout {
  readonly harnessHome?: string;
  readonly templateLabels?: Readonly<Record<string, string>>;
  readonly workspacePath: string;
  readonly workspaceMountPaths?: ReadonlyMap<string, string>;
  readonly environment?: Readonly<Record<string, string>>;
  readonly resources: Readonly<Record<string, unknown>>;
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
  if (options.kubernetes.serviceAccount.mode !== "gatewayConfigured") {
    throw new OpenShellSandboxConfigurationFailure(
      "OpenShell serviceAccount mode must be gatewayConfigured.",
    );
  }
  configurationObject(options.kubernetes.sandboxDataMount, "OpenShell sandbox data mount");
  const mount = options.kubernetes.sandboxDataMount;
  if (
    mount.subPath !== "workspace" ||
    mount.mountPath !== "/sandbox/oce/workspace" ||
    mount.readOnly !== false ||
    options.policy.filesystem?.readOnly?.some(
      (path) => path === "/sandbox" || path.startsWith("/sandbox/"),
    )
  ) {
    throw new ConfigurationValidationError([
      {
        path: "/kubernetes/sandboxDataMount",
        code: "INVALID_VALUE",
        message:
          "OpenShell requires writable /sandbox and the logical workspace at /sandbox/oce/workspace.",
      },
    ]);
  }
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
}

export const configurationSchema = Object.freeze({
  type: "object",
  required: ["gateway", "kubernetes", "policy"],
  additionalProperties: false,
  properties: {
    gateway: {
      type: "object",
      additionalProperties: false,
      properties: {
        managedPluginMiddleware: { type: "string", pattern: "^https://" },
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

export abstract class OpenShellSandboxDriver implements SandboxDriver {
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
  private readonly backend: Backend<OpenShellGateway>;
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
    this.supportsHarnessExecutionMode = Object.freeze({
      openclaw: Object.freeze({
        embedded: Object.freeze({ supported: false }),
        dedicated: Object.freeze({ supported: true }),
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

  abstract ensureNamespace(context: SandboxNamespaceContext): Promise<void>;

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
        !admitsFrozenWorkspace(context.revision, context.requirements.image, workspaceRoute.value))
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
    const reconciled = await this.reconcileHarness(context, result, create, git?.existingSandboxId);
    await checkEffectivePolicy();
    if (!staged) {
      await this.initializeWorkspace(context, reconciled, client);
    }
    return reconciled;
  }

  protected abstract harnessSpec(
    context: SandboxHarnessContext,
    runtimeProvider: string,
    providerEnvironment: ReadonlySet<string>,
    binding?: WorkspaceNodeBinding,
    egressPolicy?: Readonly<Record<string, unknown>>,
    plugin?: ReturnType<typeof openShellPluginPolicy>,
    mcpPolicies?: ReturnType<typeof openShellManagedMcpPolicies>,
  ): ReturnType<typeof sandboxLaunchSpec>;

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

  protected abstract gitScopeAnnotations(revision: Readonly<AgentRevision>): Record<string, string>;

  protected abstract retainedGitSandbox(
    context: SandboxHarnessContext,
  ): ((sandbox: OpenShellSandboxResponse) => Promise<void>) | undefined;

  protected abstract verifyGitSandbox(
    client: OpenShellGatewayClient,
    observed: OpenShellSandboxResponse,
    create: Omit<OpenShellSandboxCreateRequest, "requestId">,
    signal: AbortSignal,
    sourcePolicy?: Readonly<Record<string, unknown>>,
  ): Promise<void>;

  protected abstract reconcileHarness(
    context: SandboxHarnessContext,
    sandbox: SandboxResourceRef,
    create: Omit<OpenShellSandboxCreateRequest, "requestId">,
    existingSandboxId?: string,
  ): Promise<SandboxResourceRef>;

  abstract gitRuntimeProviderName(revision: Readonly<AgentRevision>): string;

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
    const { client, service } = await this.exactHarnessService(context);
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
    const { client, service } = await this.exactHarnessService(context);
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

  protected abstract workspaceInitializationPath(context: SandboxHarnessContext): string;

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
    const { service } = await this.exactHarnessService(context);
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
      const { client, service } = await this.exactHarnessService(context);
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
  ): Promise<{
    readonly client: OpenShellGatewayClient;
    readonly service: NonNullable<Awaited<ReturnType<OpenShellGatewayClient["getService"]>>>;
  }> {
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

  abstract cleanup(
    context: SandboxNamespaceContext & { readonly revision?: Readonly<AgentRevision> },
  ): Promise<void>;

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
    const routes = compileOpenShellCredentialPolicy(
      deployment,
      undefined,
      this.nativeSourceOwner,
    ).credentialRoutes;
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
    const removable = new Map<string, string>();
    for (const [name, value] of Object.entries(admittedNetworks)) {
      const rule = asRecord(value);
      const endpoints = rule?.endpoints;
      if (!Array.isArray(endpoints) || endpoints.length !== 1) {
        continue;
      }
      const provider = asRecord(asRecord(endpoints[0])?.credential_binding)?.provider;
      const route = routes.find(
        (candidate) =>
          candidate.provider === provider &&
          candidate.endpointPath === asRecord(endpoints[0])?.path &&
          candidate.host === asRecord(endpoints[0])?.host &&
          sameOpenShellPolicy(rule?.binaries, [{ path: candidate.binary }]) &&
          sameOpenShellPolicy(asRecord(endpoints[0])?.ports, [candidate.port]),
      );
      if (route) {
        removable.set(name, route.binding.bindingRef);
      }
    }
    if (
      removable.size !== routes.length ||
      [...removable.values()].filter((ref) => ref === bindingRef).length !== selected.length
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "The admitted staged credential routes differ from the revision.",
      );
    }
    const retained = Object.fromEntries(
      Object.entries(admittedNetworks).filter(([name]) => Object.hasOwn(currentNetworks, name)),
    );
    if (
      Object.keys(admittedNetworks).some(
        (name) => !Object.hasOwn(currentNetworks, name) && !removable.has(name),
      ) ||
      !sameOpenShellPolicy(current.policy, { ...admitted, network_policies: retained })
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "The current Sandbox policy differs from the admitted credential routes.",
      );
    }
    const reduced = {
      ...admitted,
      network_policies: Object.fromEntries(
        Object.entries(currentNetworks).filter(([name]) => removable.get(name) !== bindingRef),
      ),
    };
    const overlapsSelected = (networks: Record<string, unknown>) =>
      selected.some((route) =>
        openShellNetworkRouteMayOverlap(
          openShellNetworksOverlappingCredentialPath(networks, route.path),
          route,
        ),
      );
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
    let candidate = attached
      ? stagedCredentialPolicies(
          baseline,
          context.revision,
          snapshot,
          attached.activeBindingRefs,
          this.nativeSourceOwner,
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
      input.snapshot.repositoryNetworkPolicy !== undefined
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

  protected abstract networkPolicyBaseline(
    client: OpenShellGatewayClient,
    request: { readonly workspace: string; readonly sandbox: string },
    sandbox: OpenShellSandboxResponse,
    revision: Readonly<AgentRevision>,
    signal: AbortSignal,
  ): Promise<Readonly<Record<string, unknown>>>;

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

  protected abstract ensureRuntimeProvider(
    client: OpenShellGatewayClient,
    workspace: string,
    context: SandboxHarnessContext,
    profileId: string,
    config: Readonly<Record<string, string>>,
    credentials: Readonly<Record<string, string>>,
    credentialExpirationTimes: Readonly<Record<string, string>>,
  ): Promise<{ readonly name: string; readonly created: boolean }>;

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

  harnessResource(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef {
    return this.sandboxRef(context);
  }

  protected abstract sandboxRef(
    context: Pick<SandboxHarnessContext, "namespace" | "revision">,
  ): SandboxResourceRef;
}
