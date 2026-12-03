import type { ChannelProviderDriver } from "@openclaw-enterprise/contracts";
import {
  BUNDLED_CHANNEL_DRIVERS,
  createChannelProviders,
  DEFAULT_CHANNEL_DRIVER_SELECTIONS,
  isBundledChannelDriverId,
  type BundledChannelDriverId,
} from "../drivers/channel/index.ts";
import { sandboxNamespaceLifecycleBinding } from "./namespace-lifecycle.ts";
import {
  CHART_RUNTIME_AUDIT_CA_PATH,
  chartRuntimeAudit,
  controlPlaneAuditEnabled,
} from "./control-plane-audit.ts";
import { resolveModelCredentialPreset } from "./model-credential-presets.ts";
import {
  admitOpenShellRepositoryCredentials,
  openShellRepositorySourceCeiling,
  prepareOpenShellRepositorySource,
  resolveOpenShellRepositoryBinding,
  supportsOpenShellCredentialDeployment,
} from "./openshell-credential-admission.ts";
import {
  admitStrandsBoxRepositoryCredentials,
  strandsBoxAgentModelGrant,
  supportsStrandsBoxCredentialDeployment,
} from "./strands-box-credential-admission.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box/driver.ts";
import { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import type { NamespaceLifecycleBinding } from "@openclaw-enterprise/occ";
import {
  openShellProxyConfiguration,
  openShellRepositoryConfiguration,
  openShellGitChartListener,
  validateOpenShellRepositoryTransport,
} from "../drivers/egress-proxy/openshell-configuration.ts";
import { githubRepositoryConfiguration } from "../drivers/repo/github/installation.ts";
import type { GitHubRepositoryRegistry } from "../drivers/repo/github/access/registry.ts";
import { openAiStaticProviderRef } from "../drivers/egress-proxy/openai-provider.ts";
import { openShellGitOriginRefusal } from "../drivers/sandbox/openshell/git-network-policy.ts";
import type { RepositoryTransportBinding } from "./repository-credentials/contracts.ts";
import {
  OpenShellSandboxDriver,
  type OpenShellSandboxDriverSelection,
} from "../drivers/sandbox/openshell/driver.ts";
import type { OpenShellSandboxDriverOptions } from "../drivers/sandbox/openshell/driver.ts";
import type {
  CredentialProxyDriver,
  LegacyEgressProxyDriver,
} from "@openclaw-enterprise/contracts";
import type { OpenShellProxyOptions } from "../drivers/egress-proxy/openshell.ts";
import type { EgressAuthorityConfiguration } from "./egress-authority.ts";
import {
  ChartListenerMismatchError,
  chartListeners,
  InstallationFieldError,
  type InstallationFieldDetail,
  requireChartGatewayRouting,
  requireChartListener,
} from "./installation-fields.ts";
import {
  requireConfiguration,
  serializeStartupConfiguration,
} from "@openclaw-enterprise/contracts";
import {
  isSupportedPermission,
  parseRepositoryNetworkPolicyCeiling,
  PERMISSION_ACTIONS,
  RepositoryNetworkPolicyAdmissionError,
  RESOURCE_KINDS,
  SandboxNetworkPolicyConfiguration,
  validateSandboxNetworkGrants,
} from "@openclaw-enterprise/contracts";
import type {
  RepositoryNetworkPolicyCeiling,
  SandboxNetworkGrant,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import { readFile } from "node:fs/promises";
import { createHash, X509Certificate } from "node:crypto";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Backend,
  GitHubRepositoryCredentialBackendDefinition,
  ComputeDriver,
  ConfigurationDriver,
  DriverImplementation,
  IAMDriver,
  Identity,
  BackendDefinition,
  OpenShellBackendDefinition,
  Permission,
  PresetDraftDefinition,
  BackendSummary,
  RepositoryPolicyDriver,
  NativeRepositorySender,
  PluginDriver,
  SandboxDriver,
  SecretDriver,
} from "@openclaw-enterprise/contracts";
import { NativeIAMDriver, type NativeIAMStateStore } from "@openclaw-enterprise/iam";
import {
  InstalledDriver,
  SandboxRepositoryRecipientUnverifiedError,
  AuthorizationDeniedError,
  DependencyUnavailableError,
  validateBackendDefinitions,
  type BundledPresetVersion,
  type ControllerOptions,
  type CredentialProxyCapacity,
  type InstallationIAMConfiguration,
  type NativeWorkerSupport,
  resolveCredentialProxyCapacity,
  type OpenClawController,
  DriverConfigurationRegistry,
  type PostgresPlatformState,
  type SkippedDefaultPreset,
} from "@openclaw-enterprise/occ";

import {
  KubernetesComputeDriver,
  PreprovisionedKubernetesNamespace,
  type KubernetesComputeDriverOptions,
} from "../drivers/compute/kubernetes/index.ts";
import {
  StrandsBoxSandboxDriver,
  type StrandsBoxOptions,
} from "../drivers/sandbox/strands-box/driver.ts";
import { ManagedOpenShellSandbox } from "../drivers/sandbox/openshell/managed.ts";
import { refuseRewrittenIpv4Host, refuseWrittenUserinfo } from "../auth/configuration.ts";
import {
  createExternalDriver,
  createExternalSandboxDriver,
  loadDriverPackage,
} from "./driver-packages.ts";
import { SshComputeDriver, type SshComputeDriverOptions } from "../drivers/compute/ssh/index.ts";
import {
  KubernetesConfigurationDriver,
  type KubernetesConfigurationDriverOptions,
} from "../drivers/configuration/kubernetes/index.ts";
import {
  KubernetesSecretDriver,
  type KubernetesSecretDriverOptions,
} from "../drivers/secret/kubernetes/index.ts";
import { type LoggingConfiguration, operationalLoggingConfiguration } from "../logging.ts";
import {
  closed,
  type ConfigurationRecord,
  nonempty,
  object,
  startupConfiguration,
} from "./startup-file.ts";
import { OCCPluginDriver, CodexPluginDriver } from "../drivers/plugin/index.ts";
import { createGatewayNodeEnrollment } from "../gateway/node-enrollment-client.ts";
import { readWorkspaceFilesApiKey } from "./workspace-files.ts";
import { TokenService } from "../backends/token-service/service.ts";
import { GitHubRepositoryPolicy } from "../drivers/repo/github/policy.ts";
import { loadRepositoryPolicy } from "./repository-credentials/policy.ts";
import type { PreparedRepositoryGitConfiguration } from "../backends/repository-credentials/prepared-git-owner.ts";
import {
  createOpenShellBackend,
  isOpenShellGatewayEligible,
  type OpenShellGateway,
} from "../backends/openshell/backend.ts";
import { OCCTokenServiceDriver } from "../drivers/token-service/occ/driver.ts";
import { OpenShellTokenServiceDriver } from "../drivers/token-service/openshell/driver.ts";

import { loadInstallationPresets, type ShadowedDefaultPreset } from "./installation-presets.ts";

export { loadOperationalLoggingConfiguration } from "./startup-file.ts";

/**
 * Gateway transport and placement identity of the bundled OpenShell Sandbox configuration.
 * Operational defaults (network policies, filesystem/process defaults, Agent resources,
 * readiness waits, startupDelayMs, logLevel, etc.) are excluded so routine Installation
 * config edits do not invalidate existing revisions' registrations. `kubernetes.sandboxDataMount`
 * is included because legacy mode freezes `mountPath` into admitted Agent configurations while
 * mounting the approved PVC at the configured path on launch.
 */
function openShellSandboxRegistrationIdentity(
  configuration: OpenShellSandboxDriverOptions,
): Readonly<Record<string, unknown>> {
  const integrationMode = configuration.integrationMode ?? "legacy";
  const { claimName, subPath, mountPath, readOnly } = configuration.kubernetes.sandboxDataMount;
  return {
    integrationMode,
    sandboxNamePrefix:
      configuration.sandboxNamePrefix ?? (integrationMode === "service" ? "oc" : "sb"),
    sandboxDataMount: {
      ...(claimName === undefined ? {} : { claimName }),
      subPath,
      mountPath,
      readOnly,
    },
    ...(configuration.gateway?.managedPluginMiddleware === undefined
      ? {}
      : { managedPluginMiddleware: configuration.gateway.managedPluginMiddleware }),
    ...(configuration.egress === undefined ? {} : { egress: configuration.egress }),
  };
}

/**
 * Transport and identity settings of the bundled OpenShell Backend.
 * Pure RPC timeout tuning (`requestTimeoutMs`) is excluded.
 */
function openShellBackendRegistrationIdentity(
  backend: OpenShellBackendDefinition,
): Readonly<Record<string, unknown>> {
  const { requestTimeoutMs: _timeout, ...configuration } = backend.configuration;
  return {
    id: backend.id,
    type: backend.type,
    drivers: backend.drivers,
    configuration,
  };
}

export interface StartupConfigurationSnapshot {
  readonly configuration?: ConfigurationRecord;
  readonly configurationPath?: string;
  readonly logging: LoggingConfiguration;
  readonly observability?: { readonly url: string };
}

export interface SelectedDriverConfiguration<T = ConfigurationRecord> {
  readonly id: string;
  readonly implementation: string;
  readonly package?: string;
  readonly configuration: T;
  readonly definition: DriverImplementation;
  readonly startupConfiguration?: Readonly<Record<string, unknown>>;
}

export interface InstallationStartupConfiguration {
  readonly repository?: SelectedDriverConfiguration;
  readonly sandboxNetworkPolicyCeiling?: readonly SandboxNetworkGrant[];
  readonly repositoryNetworkPolicyCeiling?: RepositoryNetworkPolicyCeiling;
  /** RFC-0026 configured Roles, Groups, and Group bindings; see the configuration reference. */
  readonly iam?: InstallationIAMConfiguration;
  readonly occ: { readonly cluster: string };
  readonly logging: LoggingConfiguration;
  readonly presets?: { readonly includeDefaults: boolean; readonly files?: readonly string[] };
  readonly observability?: { readonly url: string };
  /** Declares a runtime image built with native worker support; see configuration reference. */
  readonly runtime?: { readonly nativeWorkerSupport: NativeWorkerSupport };
  /** `drivers.credential_proxy.requestCapacity`, resolved; absent without a Credential Proxy. */
  readonly credentialProxyCapacity?: CredentialProxyCapacity;
  readonly backend: readonly BackendDefinition[];
  readonly drivers: {
    readonly configuration: SelectedDriverConfiguration;
    readonly iam: SelectedDriverConfiguration<ConfigurationRecord>;
    readonly compute: SelectedDriverConfiguration;
    readonly secret: SelectedDriverConfiguration;
    readonly sandbox?: SelectedDriverConfiguration;
    readonly credential_proxy?: SelectedDriverConfiguration;
    readonly token_service?: SelectedDriverConfiguration;
    readonly plugin?: readonly SelectedDriverConfiguration[];
    /** Resolved bundled Channel Drivers; an omitted list selects every bundled Driver. */
    readonly channel: readonly SelectedDriverConfiguration[];
    readonly service_account?: { readonly id: string };
  };
}

/** Definitions and safe startup projections stay with their selected process identities. */
export function installationDriverConfigurations(
  installation: InstallationStartupConfiguration | undefined,
): readonly import("@openclaw-enterprise/occ").DriverConfigurationRegistration[] {
  const { plugin = [], channel = [], ...drivers } = installation?.drivers ?? {};
  const selections = [
    ...Object.entries(drivers),
    ...plugin.map((selection) => ["plugin", selection] as const),
    ...channel.map((selection) => ["channel", selection] as const),
  ];
  return selections.flatMap(([capability, selection]) => {
    if (!("definition" in selection)) {
      return [];
    }
    const { startupConfiguration } = selection;
    return [
      {
        capability: capability as import("@openclaw-enterprise/contracts").DriverCapability,
        driverId: selection.id,
        implementation: selection.implementation,
        definition: selection.definition,
        ...(startupConfiguration === undefined ? {} : { startupConfiguration }),
      },
    ];
  });
}

/**
 * Controller options supplied by the Installation and its selected Repository registry. API
 * compositions spread them unchanged, so a startup setting cannot be dropped before OCC.
 */
export function installationControllerOptions(
  installation: InstallationStartupConfiguration | undefined,
  repositoryRegistry?: GitHubRepositoryRegistry,
): Pick<
  ControllerOptions,
  | "driverConfigurations"
  | "sandboxNetworkPolicyCeiling"
  | "repositoryNetworkPolicyCeiling"
  | "iamConfiguration"
  | "nativeWorkerSupport"
  | "credentialProxyCapacity"
  | "modelCredentialSourcePresets"
  | "agentModelGrant"
  | "modelCredentialPreset"
  | "repositoryCredentialAdmission"
  | "stagedRepositoryCeiling"
  | "prepareStagedRepositorySource"
  | "resolveStagedRepositoryBinding"
  | "supportsStagedRepositoryRecipient"
  | "supportsCredentialDeployment"
> {
  const tokenService = installation?.drivers.token_service?.implementation;
  const modelCredentialSourcePresets =
    tokenService === OCCTokenServiceDriver.implementation ||
    tokenService === OpenShellTokenServiceDriver.implementation
      ? (["openai", "codex-pat"] as const)
      : undefined;
  return {
    modelCredentialSourcePresets,
    modelCredentialPreset: resolveModelCredentialPreset,
    repositoryCredentialAdmission: (input) =>
      input.sandbox instanceof StrandsBoxSandboxDriver
        ? admitStrandsBoxRepositoryCredentials(repositoryRegistry, input)
        : admitOpenShellRepositoryCredentials(repositoryRegistry, input),
    ...(repositoryRegistry && {
      stagedRepositoryCeiling: (input) =>
        openShellRepositorySourceCeiling(repositoryRegistry, input),
      prepareStagedRepositorySource: (input) =>
        prepareOpenShellRepositorySource(repositoryRegistry, input),
      resolveStagedRepositoryBinding: (input) =>
        resolveOpenShellRepositoryBinding(repositoryRegistry, input),
    }),
    supportsStagedRepositoryRecipient: ({ compute, sandbox, proxy, harness }) => {
      if (!(compute instanceof KubernetesComputeDriver)) {
        return false;
      }
      const openShellPair =
        sandbox instanceof OpenShellSandboxDriver &&
        proxy instanceof OpenShellCredentialProxyDriver &&
        sandbox.repositoryAccess === undefined &&
        proxy.id === sandbox.id &&
        proxy.implementation === sandbox.implementation;
      const strandsBoxPair =
        sandbox instanceof StrandsBoxSandboxDriver &&
        proxy instanceof StrandsBoxCredentialProxyDriver &&
        sandbox.agentResponsesGrant?.allowRepositoryAccess === true &&
        harness.id === "codex" &&
        harness.mode === "dedicated" &&
        proxy.id === sandbox.id &&
        proxy.implementation === sandbox.implementation;
      if (!openShellPair && !strandsBoxPair) {
        return false;
      }
      try {
        compute.validateRepositoryCredentials(harness, sandbox.id);
        return true;
      } catch {
        return false;
      }
    },
    agentModelGrant: strandsBoxAgentModelGrant,
    supportsCredentialDeployment: (input) =>
      supportsOpenShellCredentialDeployment(input) || supportsStrandsBoxCredentialDeployment(input),
    driverConfigurations: installationDriverConfigurations(installation),
    sandboxNetworkPolicyCeiling: installation?.sandboxNetworkPolicyCeiling ?? [],
    repositoryNetworkPolicyCeiling: installation?.repositoryNetworkPolicyCeiling ?? [],
    ...(installation?.iam === undefined ? {} : { iamConfiguration: installation.iam }),
    ...(installation?.runtime === undefined
      ? {}
      : { nativeWorkerSupport: installation.runtime.nativeWorkerSupport }),
    ...(installation?.credentialProxyCapacity === undefined
      ? {}
      : { credentialProxyCapacity: installation.credentialProxyCapacity }),
  };
}

export type ServiceAccountDriverFactory = (
  controller: OpenClawController,
  state: PostgresPlatformState,
) => void;

export interface InstallationRuntimeDrivers {
  readonly channelDrivers?: readonly ChannelProviderDriver[];
  readonly defaultPresets?: readonly PresetDraftDefinition[];
  /** Bundled defaults replaced by a same-named `presets.files` entry; startup warns once each. */
  readonly shadowedDefaultPresets?: readonly ShadowedDefaultPreset[];
  /** Shipped versions of the bundled defaults, loaded even when they are not seeded. */
  readonly bundledPresetVersions?: readonly BundledPresetVersion[];
  readonly installation: InstallationStartupConfiguration;
  readonly computeDriver: ComputeDriver;
  readonly privateGatewayRuntimeAudit?: boolean;
  readonly configurationDriver: ConfigurationDriver;
  readonly secretDriver: SecretDriver;
  readonly sandboxDriver?: SandboxDriver;
  readonly protectedDriver?: InstalledDriver;
  /** Same selected Sandbox owner, with the native delivery capability when available. */
  readonly credentialDeliveryRegistration?: InstalledDriver;
  readonly openShellTokenServiceBackend?: Backend<OpenShellGateway>;
  readonly namespaceLifecycleBindings?: readonly NamespaceLifecycleBinding[];
  readonly proxyDriver?: LegacyEgressProxyDriver;
  /** Present only when this registration owns protected repository delivery. */
  readonly repositoryGitDriver?: InstalledDriver;
  readonly tokenService?: TokenService;
  readonly pluginDrivers?: readonly PluginDriver[];
  readonly repositoryPolicy?: RepositoryPolicyDriver;
  readonly repositoryAdmission?: Awaited<
    ReturnType<typeof loadRepositoryPolicy>
  >["repositoryAdmission"] & { readonly policyMode?: "built-in" };
  readonly nativeRepositorySender?: NativeRepositorySender;
  readonly preparedRepositoryGit?: PreparedRepositoryGitConfiguration;
  readonly repositoryTransport?: RepositoryTransportBinding;
  readonly repositoryRegistry?: Awaited<
    ReturnType<typeof loadRepositoryPolicy>
  >["repositoryRegistry"];
  readonly repositoryOwner?: Readonly<{
    controlSocket?: string;
    driverId: string;
    implementation: string;
    backendId: string;
  }>;
  readonly createIAMDriver: (state: NativeIAMStateStore) => IAMDriver;
}

/** Bind Source retirement to the concrete selected Proxy and its Sandbox placement. */
export function credentialSourceDeliveryBinding(
  drivers: InstallationRuntimeDrivers | undefined,
): ControllerOptions["credentialSourceDelivery"] {
  if (!drivers?.credentialDeliveryRegistration) {
    return undefined;
  }
  return async (proxy, namespace, source, signal) => {
    const compute = drivers.computeDriver;
    if (
      (!(proxy instanceof OpenShellCredentialProxyDriver) &&
        !(proxy instanceof StrandsBoxCredentialProxyDriver)) ||
      !compute.resolveSandboxNamespace
    ) {
      throw new DependencyUnavailableError(
        "The selected credential delivery Proxy cannot retire this Source.",
      );
    }
    const placed = await compute.resolveSandboxNamespace(namespace);
    signal.throwIfAborted();
    await proxy.retireSource(placed, source, signal);
  };
}

/**
 * Resolve an authorized startup actor without depending on persisted identity order.
 *
 * A refresh the policy refuses never stops startup: the copy stays and `onWarning` receives
 * one `presets.default-refresh-skipped` event naming it. The first pass skips only refusals
 * from a deny Restriction, which binds every administrator alike, so an administrator without
 * a Namespace grant never stands in for one who could refresh. If none can, the second pass
 * skips every refusal. Missing defaults still need an administrator who can create them,
 * unless a deny Restriction refuses the creation: then the default stays missing and
 * `onWarning` receives one `presets.default-create-skipped` event naming it.
 */
export async function initializeInstallationPresets(
  controller: OpenClawController,
  iam: IAMDriver,
  identities: readonly Identity[],
  defaults: readonly PresetDraftDefinition[],
  onWarning?: (event: Readonly<Record<string, unknown>>) => void,
): Promise<void> {
  if (defaults.length === 0) {
    return;
  }
  const administrators: string[] = [];
  for (const identity of identities) {
    if (identity.kind !== "principal") {
      continue;
    }
    const decision = await iam.authorize({
      principalId: identity.id,
      action: "administer",
      resource: { kind: "installation", id: controller.installation.id },
    });
    if (decision.allowed) {
      administrators.push(identity.id);
    }
  }
  let denied: AuthorizationDeniedError | undefined;
  for (const skipRefusedRefresh of ["restricted", "denied"] as const) {
    for (const principalId of administrators) {
      let skipped: readonly SkippedDefaultPreset[];
      try {
        skipped = await controller.initializeDefaultPresets(principalId, { skipRefusedRefresh });
      } catch (error) {
        // An administrator whose grant stops at the Installation (for example the admin Role
        // bound to the installation resource only) cannot create Presets in a Namespace. Each
        // attempt is one rolled-back transaction, so the next administrator starts clean.
        // Outages are not denials: they stop startup with their own error.
        if (
          !(error instanceof AuthorizationDeniedError) ||
          error instanceof DependencyUnavailableError
        ) {
          throw error;
        }
        denied = error;
        continue;
      }
      for (const preset of skipped) {
        onWarning?.({
          event:
            preset.operation === "create"
              ? "presets.default-create-skipped"
              : "presets.default-refresh-skipped",
          namespaceId: preset.namespaceId,
          ...(preset.operation === "update" ? { presetId: preset.presetId } : {}),
          presetName: preset.presetName,
          reason: preset.reason,
          restrictionIds: preset.restrictionIds,
        });
      }
      return;
    }
  }
  throw new Error(
    "Default Preset initialization requires an Installation administrator who can create Presets in every Namespace.",
    denied === undefined ? undefined : { cause: denied },
  );
}

export async function loadStartupConfigurationSnapshot(options: {
  readonly mode: "development" | "production";
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): Promise<StartupConfigurationSnapshot> {
  const startup = await startupConfiguration(options, options.mode === "production");
  const { configuration } = startup;
  const logging = operationalLoggingConfiguration(configuration?.logging);
  const observability = observabilityConfiguration(configuration?.observability);
  return Object.freeze({
    ...(configuration === undefined ? {} : { configuration }),
    ...(startup.path === undefined ? {} : { configurationPath: startup.path }),
    logging,
    ...(observability === undefined ? {} : { observability }),
  });
}

interface BundledOpenShellSandboxDriverModule extends DriverImplementation {
  readonly OpenShellSandboxDriver: new (
    configuration: ConfigurationRecord,
    selection: OpenShellSandboxDriverSelection,
  ) => SandboxDriver;
}

/**
 * Validate `drivers.credential_proxy.requestCapacity`, the request registry's in-memory bounds
 * per API process, and fill omitted bounds. Each fault names its field, never its value.
 */
function credentialProxyCapacityConfiguration(input: unknown): CredentialProxyCapacity {
  const path = "drivers.credential_proxy.requestCapacity";
  const pointer = (field?: string) =>
    `/${path.replaceAll(".", "/")}${field === undefined ? "" : `/${field}`}`;
  const value = asRecord(input);
  if (!value) {
    throw new InstallationFieldError([
      { path: pointer(), code: "INVALID_TYPE", message: `${path} must be one object.` },
    ]);
  }
  const resolved = resolveCredentialProxyCapacity(value, path);
  if (resolved.faults) {
    throw new InstallationFieldError(
      resolved.faults.map((fault) => ({
        path: pointer(fault.field),
        code: fault.code,
        message: fault.message,
      })) as [InstallationFieldDetail, ...InstallationFieldDetail[]],
    );
  }
  return resolved.capacity;
}

const IAM_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function iamName(value: unknown, path: string): string {
  if (typeof value !== "string" || !IAM_NAME.test(value)) {
    throw new Error(
      `${path} must be 1-63 lowercase letters, digits, "_", or "-", starting with a letter or digit.`,
    );
  }
  return value;
}

function iamPermission(value: unknown, path: string): Permission {
  const [resourceKind, action, extra] = typeof value === "string" ? value.split(":") : [];
  const permission = { action, resourceKind } as Permission;
  if (
    extra !== undefined ||
    !PERMISSION_ACTIONS.some((candidate) => candidate === action) ||
    !RESOURCE_KINDS.some((candidate) => candidate === resourceKind) ||
    !isSupportedPermission(permission)
  ) {
    throw new Error(`${path} must be a supported "resourceKind:action" permission.`);
  }
  // Installation authority stays with the administrator Role that bootstrap creates.
  if (resourceKind === "installation") {
    throw new Error(`${path} cannot grant an installation permission.`);
  }
  return Object.freeze(permission);
}

function unique(values: readonly string[], path: string): void {
  if (new Set(values).size !== values.length) {
    throw new Error(`${path} must not repeat an entry.`);
  }
}

function iamConfiguration(value: unknown): InstallationIAMConfiguration | undefined {
  if (value === undefined) {
    return undefined;
  }
  const configuration = object(value, "iam");
  closed(configuration, ["roles", "defaultUserGroups", "ownerRole", "roleBindings"], "iam");
  const listed = (field: string): readonly unknown[] => {
    const entries = configuration[field] ?? [];
    if (!Array.isArray(entries)) {
      throw new Error(`iam.${field} must be an array.`);
    }
    return entries;
  };
  const roles = listed("roles").map((entry, index) => {
    const path = `iam.roles[${index}]`;
    const role = object(entry, path);
    closed(role, ["id", "permissions"], path);
    if (!Array.isArray(role.permissions) || role.permissions.length === 0) {
      throw new Error(`${path}.permissions must be a nonempty array.`);
    }
    const permissions = role.permissions.map((permission, permissionIndex) =>
      iamPermission(permission, `${path}.permissions[${permissionIndex}]`),
    );
    unique(
      permissions.map(({ action, resourceKind }) => `${resourceKind}:${action}`),
      `${path}.permissions`,
    );
    return Object.freeze({
      id: iamName(role.id, `${path}.id`),
      permissions: Object.freeze(permissions),
    });
  });
  const roleIds = roles.map((role) => role.id);
  unique(roleIds, "iam.roles");
  const configuredRole = (id: unknown, path: string): string => {
    const name = iamName(id, path);
    if (!roleIds.includes(name)) {
      throw new Error(`${path} must name a Role in iam.roles.`);
    }
    return name;
  };
  const defaultUserGroups = listed("defaultUserGroups").map((group, index) =>
    iamName(group, `iam.defaultUserGroups[${index}]`),
  );
  unique(defaultUserGroups, "iam.defaultUserGroups");
  const roleBindings = listed("roleBindings").map((entry, index) => {
    const path = `iam.roleBindings[${index}]`;
    const binding = object(entry, path);
    closed(binding, ["group", "role", "scope"], path);
    let scope: "installation" | { readonly namespace: string };
    if (binding.scope === "installation") {
      scope = "installation";
    } else {
      const namespaceScope = object(binding.scope, `${path}.scope`);
      closed(namespaceScope, ["namespace"], `${path}.scope`);
      scope = Object.freeze({
        namespace: nonempty(namespaceScope.namespace, `${path}.scope.namespace`),
      });
    }
    return Object.freeze({
      group: iamName(binding.group, `${path}.group`),
      role: configuredRole(binding.role, `${path}.role`),
      scope,
    });
  });
  unique(
    roleBindings.map(({ group, role, scope }) => JSON.stringify([group, role, scope])),
    "iam.roleBindings",
  );
  return Object.freeze({
    roles: Object.freeze(roles),
    defaultUserGroups: Object.freeze(defaultUserGroups),
    ...(configuration.ownerRole === undefined
      ? {}
      : { ownerRole: configuredRole(configuration.ownerRole, "iam.ownerRole") }),
    roleBindings: Object.freeze(roleBindings),
  });
}

function runtimeConfiguration(
  value: unknown,
): { readonly nativeWorkerSupport: NativeWorkerSupport } | undefined {
  if (value === undefined) {
    return undefined;
  }
  const configuration = object(value, "runtime");
  closed(configuration, ["nativeWorkerSupport"], "runtime");
  if (configuration.nativeWorkerSupport !== "custom-image") {
    throw new Error('runtime.nativeWorkerSupport must be "custom-image" when set.');
  }
  return Object.freeze({ nativeWorkerSupport: "custom-image" });
}

function observabilityConfiguration(value: unknown): { readonly url: string } | undefined {
  if (value === undefined) {
    return undefined;
  }
  const configuration = object(value, "observability");
  closed(configuration, ["url"], "observability");
  const raw = nonempty(configuration.url, "observability.url");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("observability.url must be an absolute HTTP or HTTPS URL.");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error(
      "observability.url must be an absolute HTTP or HTTPS URL without credentials or a fragment.",
    );
  }
  // URL parsing drops an empty user info (http://@host), which profile preflight refuses.
  refuseWrittenUserinfo("observability.url", raw);
  // Other IPv4 spellings parse as a different address, so startup must not store url.href.
  refuseRewrittenIpv4Host("observability.url", raw, url);
  // A tab or newline is deleted. A backslash before the query becomes a slash, so the stored
  // href can name another host. A backslash in the query does not change the host.
  const queryAt = raw.search(/[?#]/u);
  const beforeQuery = queryAt === -1 ? raw : raw.slice(0, queryAt);
  if (/[\t\n\r]/u.test(raw) || beforeQuery.includes("\\")) {
    throw new Error(
      "observability.url must not contain a tab or newline, or a backslash before the query; the URL parser drops or rewrites them into a different host.",
    );
  }
  return Object.freeze({ url: url.href });
}

/** Keep legacy YAML and its exact identity projection private to the integration edge. */
function installationRepositoryConfiguration(input: unknown, mode: "development" | "production") {
  if (input === undefined) {
    return undefined;
  }
  const selection = object(input, "repository");
  closed(
    selection,
    ["id", "configuration", "preparedGitHub", "openShell", "nativeSender", "policyMode"],
    "repository",
  );
  const { policyMode, openShell, ...portableSelection } = selection;
  if (policyMode !== undefined && policyMode !== "built-in") {
    throw new Error('repository.policyMode must be "built-in" when supplied.');
  }
  const portable = githubRepositoryConfiguration(portableSelection);
  // Preserve native/prepared validation before transport validation. Proxy preview
  // augmentation must not enter the raw selection used for the legacy digest.
  return {
    ...portable,
    selection,
    transport: openShellRepositoryConfiguration(openShell, mode),
  };
}

/** Select one delivery route at the integration edge before binding its transport. */
function selectGitHubRepositoryDelivery(
  repository: ReturnType<typeof installationRepositoryConfiguration>,
  input: {
    externalProxy: boolean;
    bundledProxy: boolean;
    sandbox: boolean;
    bundledSandbox: boolean;
    openShellBackend: boolean;
    kubernetes: boolean;
    stagedTokenService: boolean;
  },
): "native" | "protected" | "token-service" | undefined {
  if (!repository) {
    return undefined;
  }
  const { nativeSender, prepared, transport } = repository;
  if (
    input.stagedTokenService &&
    !nativeSender &&
    !prepared &&
    !transport &&
    !input.externalProxy &&
    !input.bundledProxy
  ) {
    return "token-service";
  }
  const external = input.externalProxy && !!prepared && !transport;
  if (
    nativeSender &&
    (!prepared || input.sandbox || input.bundledProxy || input.externalProxy || transport)
  ) {
    throw new Error(
      "repository.nativeSender requires prepared GitHub custody without a Sandbox or Credential Proxy; protected Git cannot fall back to native delivery.",
    );
  }
  if (!nativeSender && !external && !(transport && input.bundledProxy)) {
    throw new Error(
      "repository requires explicitly selected protected Git delivery and prepared GitHub custody.",
    );
  }
  if (!input.kubernetes || (input.sandbox && !transport && !external)) {
    if (input.openShellBackend && input.bundledSandbox) {
      throw new SandboxRepositoryRecipientUnverifiedError();
    }
    throw new Error(
      "repository requires the bundled Kubernetes Compute Driver and a supported Git delivery selection.",
    );
  }
  return nativeSender ? "native" : "protected";
}

/** No key bytes or raw registry cross into generic installed-Driver identity composition. */
function githubRepositoryAuthorityIdentity(
  selection: SelectedDriverConfiguration,
  backend: GitHubRepositoryCredentialBackendDefinition,
  registry: GitHubRepositoryRegistry,
  configuration: ReturnType<typeof installationRepositoryConfiguration>,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({ selection, backend, registry, configuration }, (_key, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en")))
          : value,
      ),
    )
    .digest("hex");
}

const RETIRED_CREDENTIAL_DRIVERS_ADVICE =
  "Select TokenService and Credential Proxy in the Installation configuration. See docs/guides/deploy/production-upgrade-credentials.md.";

function backendConfiguration(
  value: unknown,
  serviceAccount: InstallationStartupConfiguration["drivers"]["service_account"],
  repoSelection: InstallationStartupConfiguration["repository"],
  credentialProxyId: string | undefined,
): readonly BackendDefinition[] {
  const backends = validateBackendDefinitions(value ?? []);
  if (serviceAccount !== undefined && !backends.some((backend) => backend.type === "chatgpt")) {
    throw new Error("drivers.service_account requires an owning backend entry with type chatgpt.");
  }
  if (repoSelection !== undefined && !backends.some((backend) => backend.type === "github")) {
    throw new Error("repository requires an owning backend entry with type github.");
  }
  for (const backend of backends) {
    if (backend.type === "openshell") {
      if (
        backend.drivers.credential_gateway !== undefined ||
        backend.drivers.credential_refresh !== undefined
      ) {
        throw new Error(
          `backend[${backend.id}] selects retired credential Drivers. ${RETIRED_CREDENTIAL_DRIVERS_ADVICE}`,
        );
      }
      if (backend.drivers.credential_proxy !== credentialProxyId) {
        throw new Error(
          `backend[${backend.id}].drivers.credential_proxy must match the selected drivers.credential_proxy.id; configure both or omit both.`,
        );
      }
      continue;
    }
    if (backend.type === "github") {
      if (repoSelection === undefined) {
        throw new Error(`backend[${backend.id}].drivers.repo requires repository.`);
      }
      if (backend.drivers.repo !== repoSelection.id) {
        throw new Error(
          `backend[${backend.id}].drivers.repo must match the selected repository.id.`,
        );
      }
      continue;
    }
    if (serviceAccount === undefined) {
      throw new Error(
        `backend[${backend.id}].drivers.service_account requires drivers.service_account.`,
      );
    }
    if (backend.drivers.service_account !== serviceAccount.id) {
      throw new Error(
        `backend[${backend.id}].drivers.service_account must match the selected drivers.service_account.id.`,
      );
    }
  }
  return backends;
}

export function backendSummariesFromDefinitions(
  backends: readonly BackendDefinition[],
): readonly BackendSummary[] {
  return Object.freeze(
    backends.map((backend) =>
      Object.freeze({
        id: backend.id,
        type: backend.type,
      }),
    ),
  );
}

/** `drivers.channel`: bundled Channel Drivers only, each at most once. */
function channelSelections(value: unknown): readonly SelectedDriverConfiguration[] {
  const entries = value === undefined ? DEFAULT_CHANNEL_DRIVER_SELECTIONS : value;
  if (!Array.isArray(entries)) {
    throw new Error("drivers.channel must be an array of Channel Driver selections.");
  }
  const ids = new Set<string>();
  return Object.freeze(
    entries.map((entry, index) => {
      const path = `drivers.channel[${index}]`;
      const selection = object(entry, path);
      closed(selection, ["id", "configuration"], path);
      if (!isBundledChannelDriverId(selection.id)) {
        throw new Error(
          `${path}.id must select a bundled Channel Driver: ${Object.keys(BUNDLED_CHANNEL_DRIVERS).join(", ")}.`,
        );
      }
      if (ids.has(selection.id)) {
        throw new Error(`${path}.id duplicates another Channel Driver selection.`);
      }
      ids.add(selection.id);
      const bundled = BUNDLED_CHANNEL_DRIVERS[selection.id];
      return selected(selection, "channel", bundled.implementation, bundled.definition, path);
    }),
  );
}

function selected(
  value: unknown,
  capability:
    | "configuration"
    | "iam"
    | "compute"
    | "secret"
    | "sandbox"
    | "credential_proxy"
    | "token_service"
    | "plugin"
    | "channel"
    | "repo",
  implementation: string,
  driver: DriverImplementation,
  path = `drivers.${capability}`,
): SelectedDriverConfiguration {
  const selection = object(value, path);
  const id = nonempty(selection.id, `${path}.id`);
  const configuration = object(selection.configuration, `${path}.configuration`);
  const schema = object(driver.configurationSchema, `${path}.configurationSchema`);
  if (schema.additionalProperties !== false) {
    throw new Error(`${path} must expose a closed configuration schema before construction.`);
  }
  // Registration checks the startup schema and every contributed schema.
  new DriverConfigurationRegistry().register({
    capability,
    driverId: id,
    implementation,
    definition: driver,
  });
  const validated = object(requireConfiguration(driver, configuration), `${path}.configuration`);
  let startupConfiguration: Readonly<Record<string, unknown>> | undefined;
  try {
    // Capture accepted values before a factory can mutate its own configuration input.
    startupConfiguration = serializeStartupConfiguration(schema, validated);
  } catch {
    // Unsupported inspection remains unavailable; never fall back to raw values or exception text.
  }
  return Object.freeze({
    id,
    implementation,
    ...(Object.hasOwn(selection, "package")
      ? { package: nonempty(selection.package, `${path}.package`) }
      : {}),
    configuration: validated,
    definition: driver,
    ...(startupConfiguration === undefined ? {} : { startupConfiguration }),
  });
}

/**
 * The CA bundle a dedicated Harness node trusts for its Gateway connection.
 * `OCC_GATEWAY_CA_PATH`, when set, names the Gateway-only bundle; an empty value means
 * no private Gateway CA. The chart sets it whenever the API's `NODE_EXTRA_CA_CERTS`
 * also carries other roots (the OIDC CA opt-in), so those roots stay out of Harness Pods.
 * Without it, the API's `NODE_EXTRA_CA_CERTS` is the Gateway bundle.
 */
export async function readHarnessNodeCa(
  environment: Readonly<Record<string, string | undefined>>,
): Promise<string | undefined> {
  const gatewayCaPath = environment.OCC_GATEWAY_CA_PATH;
  const path = gatewayCaPath ?? environment.NODE_EXTRA_CA_CERTS;
  if (path === undefined || path === "") {
    return undefined;
  }
  if (gatewayCaPath !== undefined && !isAbsolute(gatewayCaPath)) {
    throw new Error("OCC_GATEWAY_CA_PATH must identify an absolute mounted-file path.");
  }
  return readPublicCaBundle(path);
}

export async function readPublicCaBundle(path: string): Promise<string> {
  const bundle = await readFile(path, "utf8");
  const certificates = bundle.match(
    /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,
  );
  if (
    certificates === null ||
    certificates.reduce((rest, certificate) => rest.replace(certificate, ""), bundle).trim()
  ) {
    throw new Error("The trust bundle must contain only public CA certificates.");
  }
  return certificates.map((certificate) => new X509Certificate(certificate).toString()).join("\n");
}

const STRANDS_STAGED_MODEL_ID = "strands-box-sandbox-stock-model-source-v1";
const STRANDS_STOCK_MODEL_ID = "strands-box-sandbox-stock-model-credential-preview-v1";

export async function loadInstallationConfiguration(options: {
  readonly mode: "development" | "production";
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly packageRoot?: string;
  readonly startupConfiguration?: StartupConfigurationSnapshot;
  readonly gatewayRuntimeAudit?: NonNullable<
    ConstructorParameters<typeof KubernetesComputeDriver>[1]
  >["gatewayRuntimeAudit"];
  readonly sandboxRuntimeAudit?: OpenShellSandboxDriverSelection["runtimeAudit"];
  /** Real-runtime tests replace the transport or the Driver; never a production path. */
  readonly createOpenShellBackend?: (
    definition: OpenShellBackendDefinition,
  ) => Backend<OpenShellGateway>;
  readonly createSandboxDriver?: (
    selection: SelectedDriverConfiguration,
    backend: Backend<OpenShellGateway> | undefined,
  ) => SandboxDriver;
}): Promise<InstallationRuntimeDrivers | undefined> {
  // The loader owns an installed package's registration until the complete Driver bundle returns.
  const loaded: { externalOwner?: InstalledDriver } = {};
  try {
    return await composeInstallationConfiguration(options, loaded);
  } catch (error) {
    // Any later refusal, such as Compute requiring the enrollment contract, closes the package so
    // a refused startup can exit. A failed close does not replace the refusal.
    await loaded.externalOwner?.close().catch(() => {});
    throw error;
  }
}

function loadRepositoryNetworkPolicyCeiling(
  value: unknown,
  allowRepositoryNames: boolean,
): RepositoryNetworkPolicyCeiling | undefined {
  if (value === undefined) {
    return undefined;
  }
  try {
    return parseRepositoryNetworkPolicyCeiling(value, allowRepositoryNames);
  } catch (error) {
    if (!(error instanceof RepositoryNetworkPolicyAdmissionError)) {
      throw error;
    }
    throw new InstallationFieldError([
      { path: error.path, code: "INVALID_VALUE", message: error.message },
    ]);
  }
}

async function composeInstallationConfiguration(
  options: Parameters<typeof loadInstallationConfiguration>[0],
  loaded: { externalOwner?: InstalledDriver },
): Promise<InstallationRuntimeDrivers | undefined> {
  const environment = options.environment ?? process.env;
  if (environment.OCC_INSTALLATION_ID !== undefined) {
    throw new Error("OCC_INSTALLATION_ID is unsupported; the Installation is a singleton.");
  }
  for (const name of [
    "OCC_COMPUTE_DRIVER",
    "OCC_KUBERNETES_CONFIG_PATH",
    "OCC_NATIVE_IAM_DRIVER_ID",
  ]) {
    if (environment[name] !== undefined) {
      throw new Error(`${name} is unsupported; select Drivers in the Installation startup YAML.`);
    }
  }
  const startup = options.startupConfiguration ?? (await loadStartupConfigurationSnapshot(options));
  const { configuration, configurationPath, logging } = startup;
  if (configuration === undefined && options.mode === "production") {
    throw new Error("OCC_CONFIG_PATH must identify the Installation startup YAML.");
  }
  if (configuration === undefined) {
    return undefined;
  }
  if (
    options.mode === "development" &&
    configuration.occ === undefined &&
    configuration.drivers === undefined &&
    configuration.backend === undefined &&
    configuration.presets === undefined &&
    configuration.repositoryNetworkPolicyCeiling === undefined
  ) {
    return undefined;
  }
  const { includeDefaults, bundledPresetVersions, defaultPresets, shadowedDefaultPresets } =
    await loadInstallationPresets(configuration, configurationPath);
  const occ = object(configuration.occ, "occ");
  closed(occ, ["cluster"], "occ");
  const cluster = nonempty(occ.cluster, "occ.cluster");
  const sandboxNetworkPolicyCeiling = configuration.sandboxNetworkPolicyCeiling;
  if (sandboxNetworkPolicyCeiling !== undefined) {
    validateSandboxNetworkGrants(sandboxNetworkPolicyCeiling, "/sandboxNetworkPolicyCeiling");
  }
  const observability = observabilityConfiguration(configuration.observability);
  const iamSettings = iamConfiguration(configuration.iam);
  const runtime = runtimeConfiguration(configuration.runtime);
  const drivers = object(configuration.drivers, "drivers");
  if (Object.hasOwn(drivers, "conduit")) {
    throw new Error("drivers.conduit is retired; use drivers.credential_proxy instead.");
  }
  for (const retired of ["credential_gateway", "credential_refresh"]) {
    if (Object.hasOwn(drivers, retired)) {
      throw new Error(`drivers.${retired} is retired. ${RETIRED_CREDENTIAL_DRIVERS_ADVICE}`);
    }
  }
  closed(
    drivers,
    [
      "configuration",
      "iam",
      "compute",
      "secret",
      "sandbox",
      "credential_proxy",
      "token_service",
      "plugin",
      "channel",
      "service_account",
      "repo",
    ],
    "drivers",
  );

  let serviceAccount: InstallationStartupConfiguration["drivers"]["service_account"];
  if (drivers.service_account !== undefined) {
    const selection = object(drivers.service_account, "drivers.service_account");
    closed(selection, ["id", "configuration"], "drivers.service_account");
    const driverConfiguration = object(
      selection.configuration,
      "drivers.service_account.configuration",
    );
    closed(driverConfiguration, [], "drivers.service_account.configuration");
    serviceAccount = Object.freeze({ id: nonempty(selection.id, "drivers.service_account.id") });
  }
  if (drivers.repo !== undefined) {
    // Finding 2361: startup refuses repository.nativeSender beside a Sandbox or Credential Proxy,
    // and repository.openShell beside an installed Sandbox package, so name what fits the
    // selected Sandbox.
    const sandbox = drivers.sandbox === undefined ? undefined : asRecord(drivers.sandbox);
    const native =
      "or repository.nativeSender without drivers.sandbox or drivers.credential_proxy.";
    throw new Error(
      `drivers.repo native admission is retired. Drain accepted work ON THE ORIGINAL owner before cutover, then ${
        sandbox === undefined
          ? "configure repository.nativeSender with repository.preparedGitHub."
          : sandbox.package === undefined
            ? `configure repository.openShell with repository.preparedGitHub (the bundled OpenShell Driver refuses git-write), ${native}`
            : `configure repository.preparedGitHub with the package's drivers.credential_proxy and no repository.openShell, ${native}`
      } Do not replay uncertain work.`,
    );
  }
  const repositoryConfiguration = installationRepositoryConfiguration(
    configuration.repository,
    options.mode,
  );
  let repoSelection =
    repositoryConfiguration &&
    (selected(
      repositoryConfiguration.selection,
      "repo",
      "github",
      GitHubRepositoryPolicy,
      "repository",
    ) as SelectedDriverConfiguration<Readonly<{ sessionDurationSeconds: number }>>);
  if (repositoryConfiguration && repoSelection) {
    // Validate the original first, then retain the accepted flat policy across loader awaits.
    // Both authority projections must describe the policy used to construct the Driver.
    const policy = Object.freeze({ ...repoSelection.configuration });
    // The optional built-in spelling contributes no protected sender authority.
    const { policyMode: _policyMode, ...selection } = repositoryConfiguration.selection;
    // A non-enumerable configuration never contributed to the raw selection's digest.
    repositoryConfiguration.selection = Object.hasOwn(selection, "configuration")
      ? { ...selection, configuration: policy }
      : selection;
    repoSelection = Object.freeze({ ...repoSelection, configuration: policy });
  }
  const nativeRepositorySelection = repositoryConfiguration?.nativeSender;
  const preparedRepositoryGit = repositoryConfiguration?.prepared;
  let repositoryTransportConfiguration = repositoryConfiguration?.transport;
  const sandboxSelection =
    drivers.sandbox === undefined ? undefined : object(drivers.sandbox, "drivers.sandbox");
  if (
    sandboxSelection?.id === STRANDS_STOCK_MODEL_ID ||
    sandboxSelection?.id === STRANDS_STAGED_MODEL_ID
  ) {
    throw new InstallationFieldError([
      {
        path: "/drivers/sandbox/id",
        code: "INVALID_VALUE",
        message: "Select strands-box-sandbox to configure the bundled Strands Box Sandbox Driver.",
      },
    ]);
  }
  let proxySelection: SelectedDriverConfiguration | undefined;
  let packageProxyId: string | undefined;
  let egressAuthority: EgressAuthorityConfiguration | undefined;
  let credentialProxyCapacity: CredentialProxyCapacity | undefined;
  if (drivers.credential_proxy !== undefined) {
    const selection = object(drivers.credential_proxy, "drivers.credential_proxy");
    closed(selection, ["id", "configuration", "requestCapacity"], "drivers.credential_proxy");
    // OCC's request registry, not the Driver, owns these bounds: they apply to any Driver.
    credentialProxyCapacity = credentialProxyCapacityConfiguration(
      selection.requestCapacity === undefined ? {} : selection.requestCapacity,
    );
    const egress = object(selection.configuration, "drivers.credential_proxy.configuration");
    if (sandboxSelection?.package !== undefined) {
      const id = nonempty(selection.id, "drivers.credential_proxy.id");
      if (id !== sandboxSelection.id) {
        throw new Error("Credential Proxy must select the same installed Driver as Sandbox.");
      }
      // Both selections name one instance. Only the sandbox entry configures the package.
      closed(egress, [], "drivers.credential_proxy.configuration");
      packageProxyId = id;
    } else {
      const configuredProxy = openShellProxyConfiguration(
        egress,
        options.mode,
        repositoryTransportConfiguration,
      );
      if (
        configuredProxy.repository &&
        (!sandboxSelection || selection.id !== sandboxSelection.id)
      ) {
        throw new Error("Repository Credential Proxy must select the installed Sandbox Driver.");
      }
      repositoryTransportConfiguration = configuredProxy.repository;
      egressAuthority = configuredProxy.authority;
      const { OpenShellLegacyEgressProxyDriver } =
        await import("../drivers/egress-proxy/openshell.ts");
      proxySelection = selected(
        { ...selection, configuration: configuredProxy.policy },
        "credential_proxy",
        "openshell",
        OpenShellLegacyEgressProxyDriver,
      );
    }
  }

  requireChartListener(egressAuthority, environment, chartListeners.egressAuthority);
  requireChartListener(
    repositoryTransportConfiguration?.authority,
    environment,
    openShellGitChartListener,
  );

  const backends = backendConfiguration(
    configuration.backend,
    serviceAccount,
    repoSelection,
    proxySelection?.id ?? packageProxyId,
  );
  const openShellBackend = backends.find(
    (backend): backend is OpenShellBackendDefinition => backend.type === "openshell",
  );

  const configurationSelection = object(drivers.configuration, "drivers.configuration");
  const iamSelection = object(drivers.iam, "drivers.iam");
  const computeSelection = object(drivers.compute, "drivers.compute");
  const secretSelection = object(drivers.secret, "drivers.secret");
  const pluginEntries = drivers.plugin === undefined ? [] : drivers.plugin;
  if (!Array.isArray(pluginEntries)) {
    throw new Error("drivers.plugin must be an array of Plugin Driver registrations.");
  }
  const pluginIds = new Set<string>();
  const plugins = pluginEntries.map((entry, index) => {
    const path = `drivers.plugin[${index}]`;
    const selection = object(entry, path);
    closed(selection, ["id", "configuration"], path);
    if (selection.id !== "occ-plugin" && selection.id !== "codex-plugin") {
      throw new Error(`${path}.id must select occ-plugin or codex-plugin.`);
    }
    if (pluginIds.has(selection.id)) {
      throw new Error(`${path}.id duplicates another Plugin Driver selection.`);
    }
    pluginIds.add(selection.id);
    const Driver = selection.id === "codex-plugin" ? CodexPluginDriver : OCCPluginDriver;
    const implementation =
      selection.id === "codex-plugin" ? "occ/codex-plugin" : "occ/openclaw-plugin";
    const config = selected(selection, "plugin", implementation, Driver, path);
    return { config, driver: new Driver(config.configuration, config) };
  });
  const channels = channelSelections(drivers.channel);
  for (const [capability, selection] of [
    ["configuration", configurationSelection],
    ["iam", iamSelection],
    ["compute", computeSelection],
    ["secret", secretSelection],
    ...(sandboxSelection === undefined ? [] : ([["sandbox", sandboxSelection]] as const)),
  ] as const) {
    closed(
      selection,
      capability === "secret" ? ["id", "configuration"] : ["id", "package", "configuration"],
      `drivers.${capability}`,
    );
  }
  const packageRoot = options.packageRoot ?? fileURLToPath(new URL("../../", import.meta.url));
  if (!isAbsolute(packageRoot)) {
    throw new Error("The trusted controller package root must be absolute.");
  }
  const configurationPackage = await loadDriverPackage(
    configurationSelection,
    "configuration",
    packageRoot,
    options.packageRoot !== undefined,
  );
  const iamPackage = await loadDriverPackage(
    iamSelection,
    "iam",
    packageRoot,
    options.packageRoot !== undefined,
  );
  const computePackage = await loadDriverPackage(
    computeSelection,
    "compute",
    packageRoot,
    options.packageRoot !== undefined,
  );
  const sshCompute = computePackage === undefined && computeSelection.id === "compute-ssh";
  const kubernetesCompute = computePackage === undefined && !sshCompute;
  // Select the delivery route before loading a Sandbox package. TokenService validation
  // below enforces development mode and the matching Backend for OpenShell custody.
  const tokenServiceId = asRecord(drivers.token_service)?.id;
  const stagedOpenShellGit =
    openShellBackend !== undefined &&
    sandboxSelection?.id !== "strands-box-sandbox" &&
    (tokenServiceId === "occ" || tokenServiceId === "openshell");
  const boxLauncher =
    sandboxSelection?.id === "strands-box-sandbox"
      ? asRecord(asRecord(sandboxSelection.configuration)?.kubernetes)?.stockLauncher
      : undefined;
  const boxGrants = asRecord(boxLauncher)?.agentGrants;
  const stagedStrandsBoxGit =
    tokenServiceId === "occ" &&
    Array.isArray(boxGrants) &&
    asRecord(boxGrants[0])?.allowRepositoryAccess === true;
  const repositoryDeliveryMode = selectGitHubRepositoryDelivery(repositoryConfiguration, {
    externalProxy: packageProxyId !== undefined,
    bundledProxy: proxySelection !== undefined,
    sandbox: sandboxSelection !== undefined,
    bundledSandbox: sandboxSelection !== undefined && sandboxSelection.package === undefined,
    openShellBackend: openShellBackend !== undefined,
    kubernetes: kubernetesCompute,
    stagedTokenService:
      kubernetesCompute &&
      sandboxSelection !== undefined &&
      sandboxSelection.package === undefined &&
      options.createSandboxDriver === undefined &&
      (stagedOpenShellGit || stagedStrandsBoxGit),
  });
  const repositoryNetworkPolicyCeiling = loadRepositoryNetworkPolicyCeiling(
    configuration.repositoryNetworkPolicyCeiling,
    repositoryDeliveryMode === "token-service",
  );
  if (sshCompute && sandboxSelection !== undefined) {
    throw new Error(
      "drivers.sandbox is unsupported with compute-ssh; it requires the bundled Kubernetes Compute Driver.",
    );
  }
  const sandboxPackage =
    sandboxSelection === undefined
      ? undefined
      : await loadDriverPackage(
          sandboxSelection,
          "sandbox",
          packageRoot,
          options.packageRoot !== undefined,
        );
  const boxPackage =
    sandboxSelection?.id === "strands-box-sandbox" && sandboxPackage === undefined
      ? await import("../drivers/sandbox/strands-box/driver.ts")
      : undefined;
  const bundledSandboxPackage =
    sandboxSelection !== undefined && sandboxPackage === undefined && boxPackage === undefined
      ? await loadBundledOpenShellSandboxDriver()
      : undefined;

  let sandbox =
    sandboxSelection === undefined
      ? undefined
      : selected(
          sandboxSelection,
          "sandbox",
          sandboxPackage?.implementation ?? (boxPackage ? "strands-box" : "openshell"),
          sandboxPackage?.module ?? boxPackage ?? bundledSandboxPackage!,
        );
  const launcher =
    boxPackage && sandbox
      ? (sandbox.configuration as unknown as StrandsBoxOptions).kubernetes.stockLauncher
      : undefined;
  if (launcher && sandbox) {
    // Pin the saved revision to this credential boundary before a worker can prepare it.
    sandbox = Object.freeze({
      ...sandbox,
      id: launcher.agentGrants ? STRANDS_STAGED_MODEL_ID : STRANDS_STOCK_MODEL_ID,
      ...(launcher.agentGrants && {
        definition: {
          ...sandbox.definition,
          configurationContributions: [SandboxNetworkPolicyConfiguration],
        },
      }),
    });
  }
  let tokenServiceSelection: SelectedDriverConfiguration | undefined;
  if (drivers.token_service !== undefined) {
    const selection = object(drivers.token_service, "drivers.token_service");
    closed(selection, ["id", "configuration"], "drivers.token_service");
    if (selection.id === "occ") {
      tokenServiceSelection = selected(
        selection,
        "token_service",
        OCCTokenServiceDriver.implementation,
        OCCTokenServiceDriver,
      );
    } else if (selection.id === "openshell" && options.mode === "development") {
      tokenServiceSelection = selected(
        selection,
        "token_service",
        OpenShellTokenServiceDriver.implementation,
        OpenShellTokenServiceDriver,
      );
    } else {
      throw new Error("drivers.token_service.id must select occ, or openshell in development.");
    }
  }
  if (
    launcher?.agentGrants &&
    (tokenServiceSelection?.implementation !== OCCTokenServiceDriver.implementation ||
      options.createSandboxDriver ||
      sandboxNetworkPolicyCeiling?.length ||
      (!launcher.agentGrants[0]?.allowRepositoryAccess && repositoryNetworkPolicyCeiling?.length))
  ) {
    throw new Error(
      "Staged Strands Box requires the bundled Sandbox, OCC TokenService and no additional network grants.",
    );
  }
  const openShellServiceIntegration =
    kubernetesCompute &&
    sandbox !== undefined &&
    sandboxPackage === undefined &&
    (sandbox.configuration as unknown as OpenShellSandboxDriverOptions).integrationMode ===
      "service";
  if (openShellServiceIntegration && environment.OCC_CHART_OPENSHELL_AUDIT === "true") {
    throw new Error(
      "OpenShell network audit requires a separate Sandbox per revision (integrationMode: legacy).",
    );
  }
  if (openShellServiceIntegration && options.createSandboxDriver !== undefined) {
    throw new Error(
      "Managed Kubernetes + OpenShell Compute requires its bundled Sandbox collaborator.",
    );
  }

  const configured = selected(
    configurationSelection,
    "configuration",
    configurationPackage?.implementation ?? "occ/kubernetes-configmap",
    configurationPackage?.module ?? KubernetesConfigurationDriver,
  );
  const iam = selected(
    iamSelection,
    "iam",
    iamPackage?.implementation ?? "occ/native-iam",
    iamPackage?.module ?? NativeIAMDriver,
  );
  const bundledCompute = sshCompute
    ? { implementation: "occ/ssh", module: SshComputeDriver }
    : { implementation: "occ/kubernetes", module: KubernetesComputeDriver };
  const compute = selected(
    computeSelection,
    "compute",
    computePackage?.implementation ?? bundledCompute.implementation,
    computePackage?.module ?? bundledCompute.module,
  );
  if (kubernetesCompute) {
    requireChartGatewayRouting(
      (compute.configuration as unknown as KubernetesComputeDriverOptions).gatewayRouting,
      environment,
    );
  }
  const createOpenShellSandbox = (
    configuration: Readonly<Record<string, unknown>>,
    selection: OpenShellSandboxDriverSelection,
  ): SandboxDriver =>
    openShellServiceIntegration
      ? new ManagedOpenShellSandbox(
          configuration as unknown as OpenShellSandboxDriverOptions,
          selection,
        )
      : new bundledSandboxPackage!.OpenShellSandboxDriver(configuration, {
          ...selection,
          ...(options.sandboxRuntimeAudit && { runtimeAudit: options.sandboxRuntimeAudit }),
        });
  const secret = selected(
    secretSelection,
    "secret",
    "occ/kubernetes-secret",
    KubernetesSecretDriver,
  );
  const namespaceBinding = environment.OCC_PREPROVISIONED_NAMESPACE;
  let preprovisionedNamespace: PreprovisionedKubernetesNamespace | undefined;
  if (namespaceBinding !== undefined) {
    const k = compute.configuration as unknown as KubernetesComputeDriverOptions;
    if (
      !kubernetesCompute ||
      configurationPackage !== undefined ||
      !k.gatewayRouting ||
      k.executionCluster !== undefined ||
      !openShellBackend ||
      !sandboxSelection ||
      sandboxPackage !== undefined ||
      (proxySelection === undefined && repositoryTransportConfiguration === undefined)
    ) {
      throw new Error(
        "A preprovisioned Namespace requires single-cluster bundled Kubernetes and OpenShell Drivers with Credential Proxy and gateway routing.",
      );
    }
    const workspace = (sandboxSelection.configuration as unknown as OpenShellSandboxDriverOptions)
      .gateway;
    preprovisionedNamespace = new PreprovisionedKubernetesNamespace(
      namespaceBinding,
      k.gatewayRouting,
      [
        ...(workspace.operatorWorkspaceResources ?? []),
        ...(workspace.networkPolicyResources ?? []),
      ].filter((resource) => resource.kind === "NetworkPolicy"),
    );
  }
  if (repositoryDeliveryMode === "native") {
    const peer = (compute.configuration as unknown as KubernetesComputeDriverOptions).network
      .repositoryCredentials;
    if (peer?.port !== 8443) {
      // A field error, so API and worker startup logs name the field (finding 2227).
      const path = "/drivers/compute/configuration/network/repositoryCredentials";
      throw new InstallationFieldError([
        peer === undefined
          ? {
              path,
              code: "REQUIRED",
              message:
                "repository.nativeSender requires drivers.compute.configuration.network.repositoryCredentials, the Kubernetes repository service peer.",
            }
          : {
              path: `${path}/port`,
              code: "INVALID_VALUE",
              message:
                "repository.nativeSender requires drivers.compute.configuration.network.repositoryCredentials.port to be 8443.",
            },
      ]);
    }
  } else if (
    kubernetesCompute &&
    (compute.configuration as unknown as KubernetesComputeDriverOptions).network
      .repositoryCredentials !== undefined
  ) {
    // The peer makes Compute project and clean up repository material Secrets. Only native
    // delivery creates them, and only its chart grants the worker Secret list, so a peer
    // left behind after a switch to protected Git fails every stop, retire and delete with a
    // 403 (finding 2212). A field error, so startup logs name the field (finding 2226).
    throw new InstallationFieldError([
      {
        path: "/drivers/compute/configuration/network/repositoryCredentials",
        code: "INVALID_VALUE",
        message:
          "drivers.compute.configuration.network.repositoryCredentials requires repository.nativeSender; remove it for protected Git or when no repository is configured.",
      },
    ]);
  }
  if (sandbox?.package !== undefined && packageProxyId !== undefined) {
    // The package owns one startup configuration. Its Sandbox-only agent
    // contributions must not be registered a second time as Credential Proxy.
    proxySelection = {
      ...sandbox,
      id: packageProxyId,
      definition: {
        configurationSchema: sandbox.definition.configurationSchema,
        validateConfiguration: (input) => sandbox.definition.validateConfiguration(input),
      },
    };
  }
  if (sandbox !== undefined && computePackage !== undefined) {
    throw new Error("drivers.sandbox requires the bundled Kubernetes Compute Driver.");
  }
  if (
    boxPackage &&
    (openShellBackend ||
      proxySelection ||
      !kubernetesCompute ||
      (compute.configuration as unknown as KubernetesComputeDriverOptions).executionCluster !==
        undefined)
  ) {
    throw new Error(
      "The Strands Box Pod driver requires same-cluster Kubernetes Compute and a sandbox-only installation.",
    );
  }
  if (
    sandbox !== undefined &&
    sandboxPackage === undefined &&
    !boxPackage &&
    openShellBackend === undefined
  ) {
    throw new Error(
      "The bundled OpenShell drivers.sandbox requires a backend entry with type openshell.",
    );
  }
  if (
    openShellBackend !== undefined &&
    (sandbox === undefined ||
      sandboxPackage !== undefined ||
      openShellBackend.drivers.sandbox !== sandbox.id)
  ) {
    throw new Error(
      `backend[${openShellBackend.id}].drivers.sandbox must match the selected bundled OpenShell drivers.sandbox.id.`,
    );
  }
  if (options.mode === "production" && kubernetesCompute) {
    const kubernetes = compute.configuration as unknown as KubernetesComputeDriverOptions;
    if (kubernetes.images.requireImmutableDigest !== true) {
      throw new Error("Production Kubernetes workloads require immutable image digests.");
    }
    if (kubernetes.runtime === undefined) {
      throw new Error(
        "Production Kubernetes workloads require the explicitly configured Codex runtime.",
      );
    }
    // Kubernetes Compute runs the Harness itself, so production Agents need their projected
    // ServicePrincipal credentials. A Sandbox Driver may instead use its own infrastructure
    // identity (plan 0044), so only Sandbox-backed installs may disable it (finding 1753).
    if (
      sandbox === undefined &&
      kubernetes.servicePrincipalCredentials.mode !== "projectedServiceAccountToken"
    ) {
      throw new InstallationFieldError([
        {
          path: "/drivers/compute/configuration/servicePrincipalCredentials/mode",
          code: "INVALID_VALUE",
          message:
            "drivers.compute.configuration.servicePrincipalCredentials.mode must be projectedServiceAccountToken in production unless a Sandbox Driver is selected.",
        },
      ]);
    }
  }
  const installation = Object.freeze({
    occ: Object.freeze({ cluster }),
    ...(sandboxNetworkPolicyCeiling === undefined ? {} : { sandboxNetworkPolicyCeiling }),
    ...(repositoryNetworkPolicyCeiling === undefined ? {} : { repositoryNetworkPolicyCeiling }),
    ...(iamSettings === undefined ? {} : { iam: iamSettings }),
    presets: Object.freeze({ includeDefaults }),
    logging,
    ...(observability === undefined ? {} : { observability }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(credentialProxyCapacity === undefined ? {} : { credentialProxyCapacity }),
    backend: backends,
    ...(repoSelection === undefined ? {} : { repository: repoSelection }),
    drivers: Object.freeze({
      configuration: configured,
      iam,
      compute,
      secret,
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(proxySelection === undefined ? {} : { credential_proxy: proxySelection }),
      ...(tokenServiceSelection === undefined ? {} : { token_service: tokenServiceSelection }),
      plugin: plugins.map(({ config }) => config),
      channel: channels,
      ...(serviceAccount === undefined ? {} : { service_account: serviceAccount }),
    }),
  });
  const configurationDriver =
    configurationPackage === undefined
      ? new KubernetesConfigurationDriver(
          configured.configuration as unknown as KubernetesConfigurationDriverOptions,
          { id: configured.id, implementation: configured.implementation, preprovisionedNamespace },
        )
      : createExternalDriver(configurationPackage.module, configured, "configuration");
  // One gateway object serves both member Drivers, so they share clients and naming.
  const openShell =
    openShellBackend === undefined
      ? undefined
      : (options.createOpenShellBackend?.(openShellBackend) ??
        createOpenShellBackend(openShellBackend));
  const repositoryBackend = backends.find((backend) => backend.type === "github");
  let repositoryRuntime;
  if (repoSelection !== undefined && repositoryBackend !== undefined) {
    if (nativeRepositorySelection !== undefined) {
      const { composeRepositoryAccess } = await import("./repository-credentials/platform.ts");
      repositoryRuntime = await composeRepositoryAccess(
        { backend: repositoryBackend, selection: repoSelection },
        nativeRepositorySelection,
      );
    } else {
      const policy = await loadRepositoryPolicy(
        { backend: repositoryBackend, selection: repoSelection },
        { allowNameOnlyNativeRepositories: repositoryDeliveryMode === "token-service" },
      );
      if (
        tokenServiceId === "openshell" &&
        policy.repositoryRegistry.repositories.some((entry) => !entry.repositoryId)
      ) {
        throw new Error(
          "OpenShell requires the full repository name and numeric repositoryId for each GitHub registry entry.",
        );
      }
      repositoryRuntime = Object.freeze({
        ...policy,
        authorityIdentity: githubRepositoryAuthorityIdentity(
          repoSelection,
          repositoryBackend,
          policy.repositoryRegistry,
          repositoryConfiguration,
        ),
      });
    }
  }
  validateOpenShellRepositoryTransport(repositoryTransportConfiguration, {
    prepared: preparedRepositoryGit !== undefined,
    repository: repositoryRuntime !== undefined,
    backend: openShellBackend,
    backendIndex: openShellBackend === undefined ? -1 : backends.indexOf(openShellBackend),
    sandbox: sandbox !== undefined,
    external: sandboxPackage !== undefined,
    kubernetes: kubernetesCompute,
  });
  const repositoryDelivery = {
    configuration: repositoryTransportConfiguration,
    resolveDelivery: repositoryRuntime?.resolveRepositoryDelivery,
  };
  if (
    proxySelection !== undefined &&
    sandboxPackage === undefined &&
    (!openShell ||
      !sandbox ||
      options.createSandboxDriver !== undefined ||
      !kubernetesCompute ||
      !isOpenShellGatewayEligible(openShellBackend))
  ) {
    throw new Error(
      "Protected egress requires paired Kubernetes/OpenShell Drivers and an authenticated TLS gateway endpoint.",
    );
  }
  const secretDriver = new KubernetesSecretDriver(
    secret.configuration as unknown as KubernetesSecretDriverOptions,
    {
      id: secret.id,
      implementation: secret.implementation,
      preprovisionedNamespace,
      installationSecretNamespace: environment.OCC_INSTALLATION_SECRET_NAMESPACE,
    },
  );
  const tokenService = new TokenService();
  const createCredentialDeliveryProxy = (
    pairedSandbox: SandboxDriver,
    tokenServiceImplementation: string,
  ): CredentialProxyDriver => {
    const sandbox = pairedSandbox as SandboxDriver &
      Pick<OpenShellSandboxDriver, "gitRuntimeProviderName" | "withdrawStagedCredentialRoute">;
    if (
      typeof sandbox.withdrawStagedCredentialRoute !== "function" ||
      typeof sandbox.gitRuntimeProviderName !== "function"
    ) {
      throw new Error(
        "Native credential delivery requires the paired OpenShell Sandbox policy owner.",
      );
    }
    return new OpenShellCredentialProxyDriver({
      id: pairedSandbox.id,
      implementation: pairedSandbox.implementation,
      tokenServiceImplementation,
      backend: openShell!,
      sandbox,
    });
  };
  const { sandboxDriver, registration, repositoryTransport } = await (async (): Promise<
    Pick<InstallationRuntimeDrivers, "sandboxDriver" | "repositoryTransport"> & {
      registration?: InstalledDriver;
    }
  > => {
    if (sandbox === undefined) {
      return {};
    }
    if (proxySelection === undefined && options.createSandboxDriver !== undefined) {
      return {
        sandboxDriver: validateCreatedSandboxDriver(
          options.createSandboxDriver(sandbox, openShell),
          sandbox,
        ),
      };
    }
    if (boxPackage) {
      const kubernetes = compute.configuration as unknown as KubernetesComputeDriverOptions;
      if (kubernetes.executionCluster || !kubernetes.gatewayRouting) {
        throw new Error("Strands Box requires a single cluster with Gateway routing.");
      }
      const readiness = environment.OCC_CHART_STRANDS_BOX_WORKER_READINESS;
      if (readiness !== undefined && readiness !== "enabled") {
        throw new ChartListenerMismatchError(
          "Strands Box requires Helm strandsBox.workerReadiness and gatewayRouting.enabled to be true so the worker can read ReplicaSets and reach TCP 18791.",
          "drivers.sandbox.id",
        );
      }
      return {
        sandboxDriver: new boxPackage.StrandsBoxSandboxDriver(
          sandbox.configuration as unknown as StrandsBoxOptions,
          {
            id: sandbox.id,
            authentication: kubernetes.authentication,
            dns: kubernetes.network.dns,
            routing: kubernetes.gatewayRouting,
          },
        ),
      };
    }
    if (sandboxPackage !== undefined) {
      const external = await createExternalSandboxDriver(sandboxPackage.module, sandbox, {
        legacyProxySelected: proxySelection !== undefined,
        tokenServiceSelected: tokenServiceSelection !== undefined,
        repositoryAuthorityIdentity:
          repositoryDeliveryMode === "protected" ? repositoryRuntime?.authorityIdentity : undefined,
      });
      if (!(external instanceof InstalledDriver)) {
        return { sandboxDriver: external };
      }
      loaded.externalOwner = external;
      return { sandboxDriver: external.require("sandbox"), registration: external };
    }
    if (proxySelection === undefined) {
      return {
        sandboxDriver: createOpenShellSandbox(sandbox.configuration, {
          id: sandbox.id,
          implementation: sandbox.implementation,
          backend: openShell!,
          operatorOwnedKubernetesResources: preprovisionedNamespace !== undefined,
          stagedRepositoryPolicy: repositoryDeliveryMode === "token-service",
        }),
      };
    }
    const { createOpenShellCapabilities } =
      await import("../drivers/egress-proxy/openshell-registration.ts");
    const capabilities = createOpenShellCapabilities({
      sandbox,
      backend: openShell!,
      operatorOwnedKubernetesResources: preprovisionedNamespace !== undefined,
      createSandbox: createOpenShellSandbox,
      repository: repositoryDelivery,
      proxy: {
        id: proxySelection.id,
        configuration: proxySelection.configuration as unknown as OpenShellProxyOptions,
        repositoryOriginRefusal:
          repositoryTransportConfiguration && preparedRepositoryGit?.apiOrigin !== undefined
            ? openShellGitOriginRefusal(preparedRepositoryGit.apiOrigin)
            : undefined,
        ...(egressAuthority && { exchangeAuthority: egressAuthority }),
      },
    });
    // One configured OpenShell owner, with the original capability IDs retained for v2 revisions.
    const repositoryTransport = capabilities.repositoryTransport;
    const deliveryProxy =
      tokenServiceSelection === undefined
        ? undefined
        : createCredentialDeliveryProxy(capabilities.sandbox, tokenServiceSelection.implementation);
    const openShellSandboxIdentity = openShellSandboxRegistrationIdentity(
      sandbox.configuration as unknown as OpenShellSandboxDriverOptions,
    );
    const openShellBackendIdentity = openShellBackendRegistrationIdentity(openShellBackend!);
    const owner = new InstalledDriver(
      {
        ...sandbox,
        retiredStaticProviderRefs: [openAiStaticProviderRef],
        repositoryOnly: repositoryTransport !== undefined && egressAuthority === undefined,
        configuration: {
          sandbox: openShellSandboxIdentity,
          backend: openShellBackendIdentity,
          proxy: drivers.credential_proxy,
          ...(repositoryTransport && {
            repositoryAuthorityIdentity: repositoryRuntime!.authorityIdentity,
          }),
          namespaceBinding,
        },
        compatibleConfigurations: [
          {
            sandbox: sandbox.configuration,
            backend: openShellBackend,
            proxy: drivers.credential_proxy,
            ...(repositoryTransport && {
              repositoryAuthorityIdentity: repositoryRuntime!.authorityIdentity,
            }),
            namespaceBinding,
          },
        ],
      },
      {
        capabilities: {
          sandbox: capabilities.sandbox,
          credential_proxy: capabilities.proxy!,
          ...(deliveryProxy === undefined ? {} : { credential_proxy_delivery: deliveryProxy }),
        },
        close: capabilities.close,
      },
      { sandbox: sandbox.id, credential_proxy: proxySelection.id },
    );
    return {
      sandboxDriver: owner.require("sandbox"),
      registration: owner,
      ...(repositoryTransport && { repositoryTransport }),
    };
  })();
  const protectedDriver = proxySelection === undefined ? undefined : registration;
  let credentialDeliveryRegistration =
    tokenServiceSelection !== undefined &&
    registration?.capabilities.includes("credential_proxy_delivery")
      ? registration
      : undefined;
  if (
    credentialDeliveryRegistration === undefined &&
    tokenServiceSelection !== undefined &&
    openShell !== undefined &&
    sandboxDriver !== undefined &&
    sandboxPackage === undefined &&
    !boxPackage &&
    options.createSandboxDriver === undefined
  ) {
    const deliveryProxy = createCredentialDeliveryProxy(
      sandboxDriver,
      tokenServiceSelection.implementation,
    );
    credentialDeliveryRegistration = new InstalledDriver(
      {
        id: sandboxDriver.id,
        implementation: sandboxDriver.implementation,
        configuration: {
          sandbox: openShellSandboxRegistrationIdentity(
            sandbox!.configuration as unknown as OpenShellSandboxDriverOptions,
          ),
          backend: openShellBackendRegistrationIdentity(openShellBackend!),
        },
        compatibleConfigurations: [{ sandbox: sandbox!.configuration, backend: openShellBackend }],
      },
      { capabilities: { sandbox: sandboxDriver, credential_proxy_delivery: deliveryProxy } },
    );
  }
  if (
    boxPackage &&
    sandbox &&
    sandboxDriver instanceof boxPackage.StrandsBoxSandboxDriver &&
    sandboxDriver.agentResponsesGrant
  ) {
    const deliveryProxy = new StrandsBoxCredentialProxyDriver(sandboxDriver);
    credentialDeliveryRegistration = new InstalledDriver(sandbox, {
      capabilities: { sandbox: sandboxDriver, credential_proxy_delivery: deliveryProxy },
    });
  }
  const selectsOpenShellTokenService =
    tokenServiceSelection?.implementation === OpenShellTokenServiceDriver.implementation;
  if (
    openShellBackend?.drivers.token_service !==
    (selectsOpenShellTokenService ? tokenServiceSelection?.id : undefined)
  ) {
    throw new Error(
      "The OpenShell Backend token_service member must match the selected OpenShell TokenService.",
    );
  }
  if (
    selectsOpenShellTokenService &&
    (!openShell ||
      !openShellBackend?.configuration.endpoint ||
      !isOpenShellGatewayEligible(openShellBackend) ||
      !credentialDeliveryRegistration ||
      !kubernetesCompute)
  ) {
    throw new Error(
      "The OpenShell TokenService preview requires a fixed authenticated TLS Gateway and paired Kubernetes Compute and OpenShell Sandbox and Credential Proxy.",
    );
  }
  const repositoryGitDriver = repositoryDeliveryMode === "protected" ? protectedDriver : undefined;
  // This check admits an implementation to try installation. Compute still verifies its
  // actual recipient and enforcement before release or the first eligible material read.
  repositoryGitDriver?.requireRepositoryGitTransport();
  const channelOptions = (compute.configuration as unknown as KubernetesComputeDriverOptions)
    .runtime?.channelEgress;
  const channelHost =
    channelOptions === undefined
      ? undefined
      : `${channelOptions.serviceName}.${channelOptions.envoyNamespace}.svc`;
  const channelDrivers = createChannelProviders(
    installation.drivers.channel.map(({ id, configuration }) => ({
      id: id as BundledChannelDriverId,
      configuration,
    })),
    {
      expectProxy: true,
      ...(channelHost === undefined
        ? {}
        : {
            proxyUrl: `http://${channelHost}:${channelOptions!.occListenerPort}`,
            managedProxyHosts: [channelHost],
          }),
    },
  );
  let computeDriver: ComputeDriver;
  let privateGatewayRuntimeAudit = false;
  if (computePackage !== undefined) {
    computeDriver = createExternalDriver(computePackage.module, compute, "compute");
  } else if (sshCompute) {
    computeDriver = new SshComputeDriver(
      compute.configuration as unknown as SshComputeDriverOptions,
      {
        id: compute.id,
        implementation: compute.implementation,
        lifecycleDrivers: [configurationDriver],
      },
    );
  } else {
    const kubernetes = compute.configuration as unknown as KubernetesComputeDriverOptions;
    const auditEnabled = controlPlaneAuditEnabled(
      options.mode,
      environment.OCC_CONTROL_PLANE_AUDIT_ENABLED,
    );
    const chartAudit = auditEnabled
      ? chartRuntimeAudit(environment.OCC_CHART_RUNTIME_AUDIT)
      : undefined;
    privateGatewayRuntimeAudit = chartAudit !== undefined && kubernetes.runtime !== undefined;
    const selection: NonNullable<ConstructorParameters<typeof KubernetesComputeDriver>[1]> = {
      id: compute.id,
      implementation: compute.implementation,
      lifecycleDrivers: [configurationDriver],
      channelDrivers,
      ...(options.gatewayRuntimeAudit === undefined
        ? {}
        : { gatewayRuntimeAudit: options.gatewayRuntimeAudit }),
      ...(chartAudit === undefined ||
      !privateGatewayRuntimeAudit ||
      options.gatewayRuntimeAudit === undefined
        ? {}
        : {
            gatewayRuntimeAuditTarget: {
              endpoint: chartAudit.endpoint,
              caBundle: await readPublicCaBundle(CHART_RUNTIME_AUDIT_CA_PATH),
              peer: {
                namespace: chartAudit.namespace,
                // The existing Gateway policy follows the named API Pod port after a rollout.
                port: "runtime-audit",
                podLabels: {
                  "app.kubernetes.io/name": "openclaw-enterprise",
                  "app.kubernetes.io/instance": chartAudit.release,
                  "app.kubernetes.io/component": "api",
                },
              },
            },
          }),
      ...(sandboxDriver === undefined ? {} : { sandboxDriver }),
      ...(protectedDriver === undefined ? {} : { protectedDriver }),
      ...(credentialDeliveryRegistration === undefined ? {} : { credentialDeliveryRegistration }),
      preparedTokens: tokenService,
      ...(preparedRepositoryGit === undefined || repositoryTransport || repositoryGitDriver
        ? {}
        : { preparedRepositoryIngress: true }),
      preprovisionedNamespace,
      nodeEnrollment: createGatewayNodeEnrollment(() =>
        readWorkspaceFilesApiKey(
          nonempty(environment.OCC_GATEWAY_API_KEY_PATH, "OCC_GATEWAY_API_KEY_PATH"),
        ),
      ),
      readNodeCa: () => readHarnessNodeCa(environment),
    };
    computeDriver = new KubernetesComputeDriver(kubernetes, selection);
  }
  const sandboxOwner: InstalledDriver | SandboxDriver | undefined =
    credentialDeliveryRegistration ?? protectedDriver ?? sandboxDriver;
  const namespaceLifecycleBindings =
    sandboxDriver === undefined || sandboxOwner?.namespaceLifecycleHooks !== undefined
      ? []
      : [sandboxNamespaceLifecycleBinding(computeDriver, sandboxDriver, sandboxOwner!)];
  const createIAMDriver = (state: NativeIAMStateStore): IAMDriver => {
    return iamPackage === undefined
      ? new NativeIAMDriver(state, { id: iam.id, implementation: iam.implementation })
      : createExternalDriver(iamPackage.module, iam, "iam", state);
  };
  if (
    options.mode === "production" &&
    (typeof computeDriver.activateRevision !== "function" ||
      typeof computeDriver.deactivateRevision !== "function" ||
      typeof computeDriver.stopRevision !== "function")
  ) {
    throw new Error(
      "Production Compute Drivers must implement activateRevision, deactivateRevision, and stopRevision.",
    );
  }
  const { repositoryPolicy: _repositoryPolicy, ...repositoryServices } = repositoryRuntime ?? {};
  return Object.freeze({
    channelDrivers,
    defaultPresets: Object.freeze(defaultPresets),
    shadowedDefaultPresets: Object.freeze(shadowedDefaultPresets),
    bundledPresetVersions,
    installation,
    computeDriver,
    ...(privateGatewayRuntimeAudit ? { privateGatewayRuntimeAudit } : {}),
    namespaceLifecycleBindings,
    configurationDriver,
    secretDriver,
    ...(sandboxDriver === undefined ? {} : { sandboxDriver }),
    ...(credentialDeliveryRegistration === undefined ? {} : { credentialDeliveryRegistration }),
    ...(selectsOpenShellTokenService && { openShellTokenServiceBackend: openShell! }),
    ...(protectedDriver === undefined
      ? {}
      : { protectedDriver, proxyDriver: protectedDriver.require("credential_proxy") }),
    ...(repositoryGitDriver && { repositoryGitDriver }),
    tokenService,
    createIAMDriver,
    pluginDrivers: plugins.map(({ driver }) => driver),
    ...repositoryServices,
    ...(repositoryRuntime && {
      repositoryAdmission: Object.freeze({
        ...repositoryRuntime.repositoryAdmission,
        policyMode: "built-in" as const,
      }),
    }),
    ...(preparedRepositoryGit ? { preparedRepositoryGit } : {}),
    ...(repositoryTransport ? { repositoryTransport } : {}),
  });
}

async function loadBundledOpenShellSandboxDriver(): Promise<BundledOpenShellSandboxDriverModule> {
  const modulePath = "../drivers/sandbox/openshell/driver.ts";
  let imported: unknown;
  try {
    imported = await import(modulePath);
  } catch {
    throw new Error("drivers.sandbox selects unavailable bundled OpenShell Sandbox Driver.");
  }
  const module = object(imported, "drivers.sandbox bundled OpenShell exports");
  if (
    typeof module.OpenShellSandboxDriver !== "function" ||
    typeof module.validateConfiguration !== "function" ||
    typeof module.configurationSchema !== "object" ||
    module.configurationSchema === null
  ) {
    throw new Error("drivers.sandbox bundled OpenShell module is not a valid Driver package.");
  }
  return module as unknown as BundledOpenShellSandboxDriverModule;
}

function validateCreatedSandboxDriver(
  driver: SandboxDriver,
  selection: SelectedDriverConfiguration,
): SandboxDriver {
  const created = object(driver, "drivers.sandbox factory result");
  if (
    created.capability !== "sandbox" ||
    created.id !== selection.id ||
    created.implementation !== selection.implementation ||
    !Array.isArray(created.facets) ||
    created.facets.length === 0 ||
    (created.ensureNamespace !== undefined && typeof created.ensureNamespace !== "function") ||
    (created.provisionHarness !== undefined && typeof created.provisionHarness !== "function") ||
    typeof created.cleanup !== "function"
  ) {
    throw new Error("drivers.sandbox factory returned an invalid Driver contract.");
  }
  return driver;
}
