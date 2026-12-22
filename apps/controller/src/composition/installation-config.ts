import {
  admitGitHubRepositoryCredentials,
  githubRepositorySourceCeiling,
  prepareGitHubRepositorySource,
  resolveGitHubRepositorySourceBinding,
} from "./github-repository-admission.ts";
import { KubernetesManifestPlatformDriver } from "../drivers/platform/manifest.ts";
import type { PlatformRegistration, PlatformBinding } from "@openclaw-enterprise/contracts";
import type { ChannelProviderDriver } from "@openclaw-enterprise/contracts";
import {
  BUNDLED_CHANNEL_DRIVERS,
  createChannelProviders,
  DEFAULT_CHANNEL_DRIVER_SELECTIONS,
  isBundledChannelDriverId,
  type BundledChannelDriverId,
} from "../drivers/channel/index.ts";
import { effectiveComputeSelection, requirePublicOriginIsolation } from "./gateway-routing.ts";
import { sandboxNamespaceLifecycleBinding } from "./namespace-lifecycle.ts";
import {
  CHART_RUNTIME_AUDIT_CA_PATH,
  chartRuntimeAudit,
  controlPlaneAuditEnabled,
} from "./control-plane-audit.ts";
import { resolveModelCredentialPreset } from "./model-credential-presets.ts";
import { openShellEndpointAddresses } from "../drivers/sandbox/openshell/endpoint-addresses.ts";
import { supportsOpenShellCredentialDeployment } from "./openshell-credential-admission.ts";
import {
  strandsBoxAgentModelGrant,
  supportsStrandsBoxPair,
} from "./strands-box-credential-admission.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box/driver.ts";
import { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import type { NamespaceLifecycleBinding } from "@openclaw-enterprise/occ";
import { githubRepositoryConfiguration } from "../drivers/repo/github/installation.ts";
import {
  OpenShellSandboxDriver,
  type OpenShellSandboxDriverSelection,
} from "../drivers/sandbox/openshell/driver.ts";
import type { OpenShellSandboxDriverOptions } from "../drivers/sandbox/openshell/driver.ts";
import { ChartListenerMismatchError, InstallationFieldError } from "./installation-fields.ts";
import {
  requireConfiguration,
  serializeStartupConfiguration,
} from "@openclaw-enterprise/contracts";
import {
  isSupportedPermission,
  parseRepositoryNetworkPolicyCeiling,
  parseSandboxNetworkPolicyDefaults,
  requireNoSandboxNetworkPolicyDefaults,
  PERMISSION_ACTIONS,
  RepositoryNetworkPolicyAdmissionError,
  RESOURCE_KINDS,
  validateSandboxNetworkGrants,
} from "@openclaw-enterprise/contracts";
import type {
  RepositoryNetworkPolicyCeiling,
  SandboxNetworkGrant,
  SandboxNetworkPolicyDefault,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import { readFile } from "node:fs/promises";
import { X509Certificate } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type {
  Backend,
  ComputeDriver,
  ConfigurationDriver,
  DriverImplementation,
  IAMDriver,
  Identity,
  NamespaceLifecycleHooks,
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
  type DedicatedModelDelivery,
  type InstallationIAMConfiguration,
  type NativeWorkerSupport,
  type OpenClawController,
  DriverConfigurationRegistry,
  type PostgresPlatformState,
  type SkippedDefaultPreset,
} from "@openclaw-enterprise/occ";

import {
  KubernetesComputeDriver,
  PreprovisionedKubernetesNamespace,
  StockKubernetesNamespace,
  type KubernetesComputeDriverOptions,
} from "../drivers/compute/kubernetes/index.ts";
import type { GatewayTraceSettings } from "../drivers/compute/kubernetes/gateway-tracing.ts";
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
import { VaultSecretDriver } from "../drivers/secret/vault.ts";
import type { VaultSecretDriverConfiguration } from "../drivers/secret/vault-configuration.ts";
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
import { GitHubRepositoryPolicy } from "../drivers/repo/github/policy.ts";
import { loadRepositoryPolicy } from "./repository-credentials/policy.ts";
import { composeLiveRepositoryPolicy } from "./live-repository-policy.ts";
import type { TempoTraceSettings } from "../backends/agent-traces/tempo.ts";
import type { PreparedRepositoryGitConfiguration } from "../backends/repository-credentials/prepared-git-owner.ts";
import {
  createOpenShellBackend,
  isOpenShellGatewayEligible,
  openShellGatewayEndpoint,
  type OpenShellGateway,
} from "../backends/openshell/backend.ts";
import { workspaceCleanupIdentity } from "../backends/openshell/workspace.ts";
import { OCCTokenServiceDriver } from "../drivers/token-service/occ/driver.ts";
import { OpenShellTokenServiceDriver } from "../drivers/token-service/openshell/driver.ts";

import { loadInstallationPresets, type ShadowedDefaultPreset } from "./installation-presets.ts";

export { loadOperationalLoggingConfiguration } from "./startup-file.ts";

interface InstallationObservability {
  readonly url?: string;
  readonly tracing?: GatewayTraceSettings & { readonly caConfigMap?: string };
  readonly traceView?: TempoTraceSettings;
}

export interface StartupConfigurationSnapshot {
  readonly configuration?: ConfigurationRecord;
  readonly configurationPath?: string;
  readonly logging: LoggingConfiguration;
  readonly observability?: InstallationObservability;
}

export interface SelectedDriverConfiguration<T = ConfigurationRecord> {
  readonly id: string;
  readonly configuredDriverId?: string;
  readonly implementation: string;
  readonly package?: string;
  readonly configuration: T;
  readonly definition: DriverImplementation;
  readonly startupConfiguration?: Readonly<Record<string, unknown>>;
}

export interface InstallationStartupConfiguration {
  readonly repository?: SelectedDriverConfiguration;
  readonly sandboxNetworkPolicyCeiling?: readonly SandboxNetworkGrant[];
  readonly sandboxNetworkPolicyDefaults?: readonly SandboxNetworkPolicyDefault[];
  readonly repositoryNetworkPolicyCeiling?: RepositoryNetworkPolicyCeiling;
  /** RFC-0026 configured Roles, Groups, and Group bindings; see the configuration reference. */
  readonly iam?: InstallationIAMConfiguration;
  readonly occ: { readonly cluster: string };
  readonly logging: LoggingConfiguration;
  readonly presets?: { readonly includeDefaults: boolean; readonly files?: readonly string[] };
  readonly observability?: InstallationObservability;
  /** Declares a runtime image built with native worker support; see configuration reference. */
  readonly runtime?: { readonly nativeWorkerSupport: NativeWorkerSupport };
  readonly backend: readonly BackendDefinition[];
  readonly drivers: {
    readonly configuration: SelectedDriverConfiguration;
    readonly iam: SelectedDriverConfiguration<ConfigurationRecord>;
    readonly compute: SelectedDriverConfiguration;
    readonly secret?: SelectedDriverConfiguration;
    readonly sandbox?: SelectedDriverConfiguration;
    readonly credential_proxy?: SelectedDriverConfiguration;
    readonly token_service?: SelectedDriverConfiguration;
    readonly plugin?: readonly SelectedDriverConfiguration[];
    readonly platform?: readonly PlatformRegistration[];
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
        ...(selection.configuredDriverId === undefined
          ? {}
          : { configuredDriverId: selection.configuredDriverId }),
        implementation: selection.implementation,
        definition: selection.definition,
        ...(startupConfiguration === undefined ? {} : { startupConfiguration }),
      },
    ];
  });
}

export function dedicatedModelDelivery(
  sandbox: SandboxDriver | undefined,
): DedicatedModelDelivery | undefined {
  // A policy-only Sandbox leaves Kubernetes Compute in charge of the Harness.
  if (sandbox?.provisionHarness === undefined) {
    return "direct";
  }
  if (sandbox instanceof StrandsBoxSandboxDriver) {
    return sandbox.modelDelivery;
  }
  return sandbox instanceof OpenShellSandboxDriver ? "proxy" : undefined;
}

/**
 * Controller options supplied by the Installation and its selected Repository registry. API
 * compositions spread them unchanged, so a startup setting cannot be dropped before OCC.
 */
export function installationControllerOptions(
  drivers: InstallationRuntimeDrivers | undefined,
  repositoryRegistry = drivers?.repositoryRegistry,
): Pick<
  ControllerOptions,
  | "dedicatedModelDelivery"
  | "driverConfigurations"
  | "sandboxNetworkPolicyCeiling"
  | "repositoryNetworkPolicyCeiling"
  | "iamConfiguration"
  | "nativeWorkerSupport"
  | "modelCredentialSourcePresets"
  | "supportsSavedModelProviders"
  | "agentModelGrant"
  | "modelCredentialPreset"
  | "repositoryCredentialAdmission"
  | "registeredRepositorySource"
  | "stagedRepositoryCeiling"
  | "prepareStagedRepositorySource"
  | "resolveStagedRepositoryBinding"
  | "supportsStagedRepositoryRecipient"
  | "supportsCredentialDeployment"
> {
  const installation = drivers?.installation;
  const pair = drivers?.nativeCredentialDelivery;
  const tokenService = installation?.drivers.token_service?.implementation;
  const modelCredentialSourcePresets =
    tokenService === OCCTokenServiceDriver.implementation ||
    tokenService === OpenShellTokenServiceDriver.implementation
      ? (["openai", "codex-pat"] as const)
      : undefined;
  return {
    dedicatedModelDelivery,
    modelCredentialSourcePresets,
    // Proxy delivery alone does not imply support for a Template-defined model route.
    supportsSavedModelProviders: pair?.kind === "openshell",
    modelCredentialPreset: resolveModelCredentialPreset,
    repositoryCredentialAdmission: (input) => {
      if (!pair || input.sandbox !== pair.sandbox) {
        return undefined;
      }
      return admitGitHubRepositoryCredentials(repositoryRegistry, input);
    },
    ...(repositoryRegistry && {
      registeredRepositorySource: (namespaceId, sourceId) =>
        repositoryRegistry.repositories.some(({ namespaces }) =>
          namespaces.some(
            (policy) => policy.namespaceId === namespaceId && policy.credentialSource === sourceId,
          ),
        ),
      stagedRepositoryCeiling: (input) => githubRepositorySourceCeiling(repositoryRegistry, input),
      prepareStagedRepositorySource: (input) =>
        prepareGitHubRepositorySource(repositoryRegistry, input),
      resolveStagedRepositoryBinding: (input) =>
        resolveGitHubRepositorySourceBinding(repositoryRegistry, input),
    }),
    supportsStagedRepositoryRecipient: ({ compute, sandbox, proxy, harness }) => {
      if (
        !(compute instanceof KubernetesComputeDriver) ||
        !pair ||
        sandbox !== pair.sandbox ||
        proxy !== pair.proxy
      ) {
        return false;
      }
      if (
        pair.kind === "strands-box" &&
        (harness.id !== "codex" ||
          harness.mode !== "dedicated" ||
          !pair.proxy.isPairedWith(pair.sandbox))
      ) {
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
    supportsCredentialDeployment: ({
      sandbox,
      proxy,
      policy,
      explain,
      deploymentGrants,
      revision,
    }) => {
      if (!pair || sandbox !== pair.sandbox || proxy !== pair.proxy) {
        return false;
      }
      return pair.kind === "openshell"
        ? supportsOpenShellCredentialDeployment({
            ...pair,
            policy,
            explain,
            revision,
            gatewayEndpoint: revision && drivers?.computeDriver.getGatewayEndpoint?.(revision),
          })
        : supportsStrandsBoxPair({ ...pair, policy, explain, deploymentGrants });
    },
    driverConfigurations: installationDriverConfigurations(installation),
    ...(installation?.sandboxNetworkPolicyCeiling === undefined
      ? {}
      : { sandboxNetworkPolicyCeiling: installation.sandboxNetworkPolicyCeiling }),
    repositoryNetworkPolicyCeiling: installation?.repositoryNetworkPolicyCeiling ?? [],
    ...(installation?.iam === undefined ? {} : { iamConfiguration: installation.iam }),
    ...(installation?.runtime === undefined
      ? {}
      : { nativeWorkerSupport: installation.runtime.nativeWorkerSupport }),
  };
}

export type ServiceAccountDriverFactory = (
  controller: OpenClawController,
  state: PostgresPlatformState,
) => void;

export interface InstallationRuntimeDrivers {
  readonly platformDrivers?: readonly PlatformBinding[];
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
  readonly secretDriver?: SecretDriver;
  readonly sandboxDriver?: SandboxDriver;
  readonly sandboxRegistration?: InstalledDriver;
  readonly credentialDeliveryRegistration?: InstalledDriver;
  readonly nativeCredentialDelivery?:
    | {
        readonly kind: "openshell";
        readonly sandbox: OpenShellSandboxDriver;
        readonly proxy: OpenShellCredentialProxyDriver;
      }
    | {
        readonly kind: "strands-box";
        readonly sandbox: StrandsBoxSandboxDriver;
        readonly proxy: StrandsBoxCredentialProxyDriver;
      };
  readonly openShellTokenServiceBackend?: Backend<OpenShellGateway>;
  readonly namespaceLifecycleBindings?: readonly NamespaceLifecycleBinding[];
  readonly pluginDrivers?: readonly PluginDriver[];
  readonly repositoryPolicy?: RepositoryPolicyDriver;
  readonly repositoryAdmission?: Awaited<
    ReturnType<typeof loadRepositoryPolicy>
  >["repositoryAdmission"] & {
    readonly policyMode?: "built-in";
    readonly live?: ReturnType<typeof composeLiveRepositoryPolicy>["repositoryAdmission"]["live"];
  };
  readonly nativeRepositorySender?: NativeRepositorySender;
  readonly preparedRepositoryGit?: PreparedRepositoryGitConfiguration;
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

// Admission-only opt-out toggles must not rotate the InstalledDriver registration digest,
// so already-saved revisions keep reconciling and renewing under their frozen policies while
// new admissions honor the toggle.
function sandboxRegistrationConfiguration(
  configuration: Readonly<Record<string, unknown>>,
  excludedCidrs: readonly string[] | undefined,
) {
  const policy = asRecord(configuration.policy);
  // Removing an exclusion can widen access even when the Sandbox YAML is unchanged.
  const registered = excludedCidrs
    ? { ...configuration, excludedCidrs: [...excludedCidrs].sort() }
    : configuration;
  if (!policy || !Object.hasOwn(policy, "deploymentNetworkGrants")) {
    return registered;
  }
  const { deploymentNetworkGrants: _optOut, ...restPolicy } = policy;
  return { ...registered, policy: restPolicy };
}

/** Bind Source retirement to the selected Proxy and its Sandbox placement. */
export function credentialSourceDeliveryBinding(
  drivers: InstallationRuntimeDrivers | undefined,
): ControllerOptions["credentialSourceDelivery"] {
  if (!drivers?.credentialDeliveryRegistration) {
    return undefined;
  }
  const proxy = drivers.credentialDeliveryRegistration.require("credential_proxy");
  const resolveNamespace = drivers.computeDriver.resolveSandboxNamespace?.bind(
    drivers.computeDriver,
  );
  return async (selected, namespace, source, signal) => {
    if (selected !== proxy || resolveNamespace === undefined) {
      throw new DependencyUnavailableError(
        "The selected credential delivery Proxy cannot retire this Source.",
      );
    }
    const placed = await resolveNamespace(namespace);
    signal.throwIfAborted();
    if (placed.id !== namespace.id) {
      throw new DependencyUnavailableError("The credential delivery Namespace changed.");
    }
    await selected.retireSource(placed, source, signal);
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

function traceConfiguration(value: unknown): InstallationObservability["tracing"] {
  if (value === undefined) {
    return undefined;
  }
  const path = "observability.tracing";
  const configuration = object(value, path);
  closed(configuration, ["enabled", "sampleRate", "receiver"], path);
  if (configuration.enabled === false) {
    return undefined;
  }
  if (configuration.enabled !== true) {
    throw new Error(`${path}.enabled must be a boolean.`);
  }
  const sampleRate = configuration.sampleRate;
  if (
    typeof sampleRate !== "number" ||
    !Number.isFinite(sampleRate) ||
    sampleRate < 0 ||
    sampleRate > 1
  ) {
    throw new Error(`${path}.sampleRate must be a number from 0 to 1.`);
  }
  const receiverPath = `${path}.receiver`;
  const receiver = object(configuration.receiver, receiverPath);
  closed(receiver, ["namespace", "service", "port", "podLabels", "caConfigMap"], receiverPath);
  const namespace = nonempty(receiver.namespace, `${receiverPath}.namespace`);
  const service = nonempty(receiver.service, `${receiverPath}.service`);
  const port = receiver.port;
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${receiverPath}.port must be an integer from 1 to 65535.`);
  }
  const labels = Object.entries(object(receiver.podLabels, `${receiverPath}.podLabels`));
  if (labels.length === 0 || labels.some(([, label]) => typeof label !== "string")) {
    throw new Error(`${receiverPath}.podLabels must contain a nonempty map of string labels.`);
  }
  const podLabels = Object.fromEntries(labels as [string, string][]);
  const caConfigMap =
    receiver.caConfigMap === undefined
      ? undefined
      : nonempty(receiver.caConfigMap, `${receiverPath}.caConfigMap`);
  return {
    sampleRate,
    receiver: { namespace, service, port, podLabels },
    ...(caConfigMap === undefined ? {} : { caConfigMap }),
  };
}

function observabilityConfiguration(value: unknown): InstallationObservability | undefined {
  if (value === undefined) {
    return undefined;
  }
  const configuration = object(value, "observability");
  closed(configuration, ["url", "tracing", "traceView"], "observability");
  const traceView = traceViewConfiguration(configuration.traceView);
  const tracing = traceConfiguration(configuration.tracing);
  return Object.freeze({
    ...(configuration.url === undefined ? {} : { url: observabilityUrl(configuration.url) }),
    ...(tracing === undefined ? {} : { tracing }),
    ...(traceView === undefined ? {} : { traceView }),
  });
}

function traceViewConfiguration(value: unknown): TempoTraceSettings | undefined {
  if (value === undefined) {
    return undefined;
  }
  const path = "observability.traceView";
  const configuration = object(value, path);
  closed(configuration, ["endpoint", "tenant", "tokenFile", "caFile"], path);
  const raw = nonempty(configuration.endpoint, path + ".endpoint");
  const endpoint = new URL(observabilityUrl(raw));
  if (endpoint.protocol !== "https:" || /[?#]/u.test(raw)) {
    throw new Error(path + ".endpoint must use HTTPS without a query or fragment.");
  }
  const tenant = nonempty(configuration.tenant, path + ".tenant");
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(tenant)) {
    throw new Error(path + ".tenant must be a single Tempo tenant name.");
  }
  const tokenFile = nonempty(configuration.tokenFile, path + ".tokenFile");
  const caFile =
    configuration.caFile === undefined
      ? undefined
      : nonempty(configuration.caFile, path + ".caFile");
  if (!tokenFile.startsWith("/") || (caFile !== undefined && !caFile.startsWith("/"))) {
    throw new Error(path + " file settings must be absolute paths.");
  }
  return {
    endpoint: endpoint.href,
    tenant,
    tokenFile,
    ...(caFile === undefined ? {} : { caFile }),
  };
}

function observabilityUrl(value: unknown): string {
  const raw = nonempty(value, "observability.url");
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
  return url.href;
}

function installationRepositoryConfiguration(input: unknown) {
  if (input === undefined) {
    return undefined;
  }
  const selection = object(input, "repository");
  if (Object.hasOwn(selection, "openShell")) {
    throw new Error(
      "repository.openShell is retired. Use an admitted TokenService Repository Source.",
    );
  }
  closed(
    selection,
    ["id", "configuration", "preparedGitHub", "nativeSender", "policyMode"],
    "repository",
  );
  const { policyMode, ...portableSelection } = selection;
  if (policyMode !== undefined && policyMode !== "built-in") {
    throw new Error('repository.policyMode must be "built-in" when supplied.');
  }
  return { ...githubRepositoryConfiguration(portableSelection), selection };
}

function selectGitHubRepositoryDelivery(
  repository: ReturnType<typeof installationRepositoryConfiguration>,
  input: { sandbox: boolean; kubernetes: boolean; stagedTokenService: boolean },
): "native" | "token-service" | undefined {
  if (!repository) {
    return undefined;
  }
  if (repository.nativeSender) {
    if (!repository.prepared || input.sandbox || !input.kubernetes) {
      throw new Error(
        "repository.nativeSender requires prepared GitHub custody and the bundled Kubernetes Compute Driver without a Sandbox.",
      );
    }
    return "native";
  }
  if (input.stagedTokenService && !repository.prepared) {
    return "token-service";
  }
  throw new SandboxRepositoryRecipientUnverifiedError();
}

const RETIRED_CREDENTIAL_DRIVERS_ADVICE =
  "Select TokenService, Sandbox, and a compatible Credential Proxy. See docs/guides/deploy/production-upgrade-credentials.md.";

function backendConfiguration(
  value: unknown,
  serviceAccount: InstallationStartupConfiguration["drivers"]["service_account"],
  repoSelection: InstallationStartupConfiguration["repository"],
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
  readonly processRole?: "api" | "worker";
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly packageRoot?: string;
  readonly startupConfiguration?: StartupConfigurationSnapshot;
  readonly gatewayRuntimeAudit?: NonNullable<
    ConstructorParameters<typeof KubernetesComputeDriver>[1]
  >["gatewayRuntimeAudit"];
  /** Real-runtime tests replace the transport or the Driver; never a production path. */
  readonly createOpenShellBackend?: (
    definition: OpenShellBackendDefinition,
  ) => Backend<OpenShellGateway>;
  readonly createSandboxDriver?: (
    selection: SelectedDriverConfiguration,
    backend: Backend<OpenShellGateway> | undefined,
  ) => SandboxDriver;
}): Promise<InstallationRuntimeDrivers | undefined> {
  const loaded: { externalOwner?: InstalledDriver } = {};
  try {
    return await composeInstallationConfiguration(options, loaded);
  } catch (error) {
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

function resolveStockKubernetesNamespace(input: {
  readonly compute: Readonly<Record<string, unknown>>;
  readonly configured: Readonly<Record<string, unknown>>;
  readonly secret: SelectedDriverConfiguration | undefined;
  readonly kubernetesCompute: boolean;
  readonly hasExternalConfiguration: boolean;
  readonly hasCustomSandboxFactory: boolean;
  readonly launcher: StrandsBoxOptions["kubernetes"]["stockLauncher"];
  readonly managedBox: boolean;
  readonly environment: NodeJS.ProcessEnv;
}): StockKubernetesNamespace | undefined {
  const { compute, configured, secret, launcher, environment } = input;
  if (compute.stockTenantAdmission === undefined) {
    return undefined;
  }
  if (input.managedBox) {
    throw new Error("Stock tenant admission requires a dedicated key without Credential Proxy.");
  }
  const stockNamespace = input.kubernetesCompute
    ? StockKubernetesNamespace.from(compute as unknown as KubernetesComputeDriverOptions)
    : undefined;
  const sameAuth =
    isDeepStrictEqual(compute.authentication, configured.authentication) &&
    secret !== undefined &&
    (secret.definition !== KubernetesSecretDriver ||
      isDeepStrictEqual(compute.authentication, secret.configuration.authentication));
  if (
    !stockNamespace ||
    input.hasExternalConfiguration ||
    !launcher ||
    input.hasCustomSandboxFactory ||
    launcher.namespace !== stockNamespace.namespaceName ||
    !sameAuth ||
    environment.OCC_PREPROVISIONED_NAMESPACE !== undefined
  ) {
    throw new Error(
      "Stock tenant admission requires bundled Kubernetes Compute and Configuration Drivers with the same cluster settings, a Secret Driver, and the matching stock Box launcher namespace.",
    );
  }
  if (
    secret?.definition === KubernetesSecretDriver &&
    (environment.OCC_INSTALLATION_SECRET_NAMESPACE ?? "oce-installation-secrets") ===
      stockNamespace.namespaceName
  ) {
    throw new Error("Installation Secrets require a namespace outside the stock Box tenant.");
  }
  return stockNamespace;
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
  const sandboxNetworkPolicyDefaults = parseSandboxNetworkPolicyDefaults(
    configuration?.sandboxNetworkPolicyDefaults,
  );
  if (
    configuration !== undefined &&
    Object.hasOwn(configuration, "sandboxNetworkPolicyCeilingOverwriteOnStartup")
  ) {
    throw new Error(
      "sandboxNetworkPolicyCeilingOverwriteOnStartup is retired; startup rules only seed an absent ceiling.",
    );
  }
  if (
    configuration === undefined ||
    (options.mode === "development" &&
      configuration.occ === undefined &&
      configuration.drivers === undefined &&
      configuration.backend === undefined &&
      configuration.presets === undefined &&
      configuration.repositoryNetworkPolicyCeiling === undefined)
  ) {
    requireNoSandboxNetworkPolicyDefaults(sandboxNetworkPolicyDefaults);
    if (startup.observability?.tracing !== undefined) {
      throw new Error(
        "observability.tracing requires an Installation with bundled Kubernetes Compute.",
      );
    }
    if (environment.OCC_CHART_GATEWAY_ROUTING !== undefined) {
      throw new ChartListenerMismatchError(
        "OCC_CHART_GATEWAY_ROUTING requires an Installation with a Compute Driver selection.",
        "drivers.compute",
      );
    }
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
  const { observability } = startup;
  const iamSettings = iamConfiguration(configuration.iam);
  const runtime = runtimeConfiguration(configuration.runtime);
  const drivers = object(configuration.drivers, "drivers");
  if (Object.hasOwn(drivers, "conduit")) {
    throw new Error("drivers.conduit is retired.");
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
      "platform",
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
  const credentialProxy = (() => {
    if (!Object.hasOwn(drivers, "credential_proxy")) {
      return undefined;
    }
    const path = "drivers.credential_proxy";
    const value = object(drivers.credential_proxy, path);
    if (typeof value.implementation !== "string" || value.implementation.length === 0) {
      throw new Error(
        `The legacy drivers.credential_proxy startup setting is retired. Set ${path}.implementation to select a delivery Driver. ${RETIRED_CREDENTIAL_DRIVERS_ADVICE}`,
      );
    }
    closed(value, ["id", "implementation"], path);
    return {
      id: nonempty(value.id, `${path}.id`),
      implementation: nonempty(value.implementation, `${path}.implementation`),
    };
  })();
  if (drivers.repo !== undefined) {
    throw new Error(
      "drivers.repo startup admission is retired. Select repository.nativeSender with repository.preparedGitHub, or configure a TokenService Repository Source.",
    );
  }
  const repositoryConfiguration = installationRepositoryConfiguration(configuration.repository);
  const repoSelection =
    repositoryConfiguration &&
    (selected(
      repositoryConfiguration.selection,
      "repo",
      "github",
      GitHubRepositoryPolicy,
      "repository",
    ) as SelectedDriverConfiguration<Readonly<{ sessionDurationSeconds: number }>>);
  const nativeRepositorySelection = repositoryConfiguration?.nativeSender;
  const preparedRepositoryGit = repositoryConfiguration?.prepared;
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
  const backends = backendConfiguration(configuration.backend, serviceAccount, repoSelection);
  const openShellBackend = backends.find(
    (backend): backend is OpenShellBackendDefinition => backend.type === "openshell",
  );
  const operatorDir = environment.OCC_CHART_OPENSHELL_OPERATOR_DIR;
  const operatorMounted = environment.OCC_CHART_OPENSHELL_OPERATOR_MOUNTED;
  if (operatorMounted !== undefined && operatorMounted !== "true" && operatorMounted !== "false") {
    throw new Error("OCC_CHART_OPENSHELL_OPERATOR_MOUNTED must be true or false.");
  }
  if (operatorDir !== undefined && (operatorDir || openShellBackend?.configuration.operatorTls)) {
    const tls = openShellBackend?.configuration.operatorTls;
    const management = openShellBackend?.configuration.auth;
    if (
      !operatorDir ||
      tls?.certificatePath !== `${operatorDir}/tls.crt` ||
      tls.privateKeyPath !== `${operatorDir}/tls.key` ||
      (management?.mode === "mtls" &&
        normalize(management.privateKeyPath).startsWith(`${operatorDir}/`))
    ) {
      throw new InstallationFieldError([
        {
          path: "/backend",
          code: "INVALID_VALUE",
          message:
            "Configure backend.openshell.operatorSecretName and OpenShell operatorTls together. Use tls.crt and tls.key under /etc/openclaw/openshell-operator and a separate key for management.",
        },
      ]);
    }
  }

  const configurationSelection = object(drivers.configuration, "drivers.configuration");
  const iamSelection = object(drivers.iam, "drivers.iam");
  const computeSelection = object(drivers.compute, "drivers.compute");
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
  const registrations = drivers.platform === undefined ? [] : drivers.platform;
  if (!Array.isArray(registrations) || registrations.length > 32) {
    throw new Error("Invalid drivers.platform.");
  }
  const platformDrivers = registrations.map((value) => new KubernetesManifestPlatformDriver(value));
  if (new Set(platformDrivers.map((d) => d.id)).size !== platformDrivers.length) {
    throw new Error("Duplicate Platform Driver ID.");
  }
  const channels = channelSelections(drivers.channel);
  for (const [capability, selection] of [
    ["configuration", configurationSelection],
    ["iam", iamSelection],
    ["compute", computeSelection],
    ...(sandboxSelection === undefined ? [] : ([["sandbox", sandboxSelection]] as const)),
  ] as const) {
    closed(selection, ["id", "package", "configuration"], `drivers.${capability}`);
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
  // Select the delivery route before loading a Sandbox package. We check the
  // matching Backend and Gateway when we compose the Sandbox and TokenService.
  const tokenServiceId = asRecord(drivers.token_service)?.id;
  const stagedOpenShellGit =
    openShellBackend !== undefined &&
    sandboxSelection?.id !== "strands-box-sandbox" &&
    credentialProxy?.implementation === "openshell" &&
    (tokenServiceId === "occ" || tokenServiceId === "openshell");
  if (
    sandboxSelection?.id === "strands-box-sandbox" &&
    Object.hasOwn(asRecord(asRecord(sandboxSelection.configuration)?.policy) ?? {}, "network")
  ) {
    throw new InstallationFieldError([
      {
        path: "/drivers/sandbox/configuration/policy/network",
        code: "UNKNOWN_FIELD",
        message:
          "Box no longer accepts endpoint lists or egress modes. Review policy.networkPolicies and the Kubernetes Compute exclusions before activation.",
      },
    ]);
  }
  const boxLauncher =
    sandboxSelection?.id === "strands-box-sandbox"
      ? asRecord(asRecord(sandboxSelection.configuration)?.kubernetes)?.stockLauncher
      : undefined;
  if (Object.hasOwn(asRecord(boxLauncher) ?? {}, "agentGrants")) {
    throw new Error(
      "stockLauncher.agentGrants is no longer supported. Review Agent and Source permissions before removing it. Select the Strands Box Credential Proxy for managed delivery.",
    );
  }
  const managedBox = boxLauncher !== undefined && credentialProxy?.implementation === "strands-box";
  const stagedStrandsBoxGit = tokenServiceId === "occ" && managedBox;
  const repositoryDeliveryMode = selectGitHubRepositoryDelivery(repositoryConfiguration, {
    sandbox: sandboxSelection !== undefined,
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
  if ((!bundledSandboxPackage && !boxPackage) || options.createSandboxDriver) {
    requireNoSandboxNetworkPolicyDefaults(sandboxNetworkPolicyDefaults);
  }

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
      configuredDriverId: sandbox.id,
      id: managedBox ? STRANDS_STAGED_MODEL_ID : STRANDS_STOCK_MODEL_ID,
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
    } else if (selection.id === "openshell") {
      tokenServiceSelection = selected(
        selection,
        "token_service",
        OpenShellTokenServiceDriver.implementation,
        OpenShellTokenServiceDriver,
      );
    } else {
      throw new Error("drivers.token_service.id must select occ or openshell.");
    }
  }
  if (
    managedBox &&
    (tokenServiceSelection?.implementation !== OCCTokenServiceDriver.implementation ||
      options.createSandboxDriver)
  ) {
    throw new Error("Staged Strands Box requires the bundled Sandbox and OCC TokenService.");
  }
  if (credentialProxy && (!sandbox || !tokenServiceSelection)) {
    throw new Error("drivers.credential_proxy requires drivers.sandbox and drivers.token_service.");
  }
  const requireCompatibleProxy = (implementation: string, sharedId?: string) => {
    if (
      credentialProxy &&
      (credentialProxy.implementation !== implementation ||
        (sharedId !== undefined && sharedId !== credentialProxy.id))
    ) {
      throw new Error("drivers.credential_proxy is incompatible with the selected Sandbox.");
    }
  };
  if (bundledSandboxPackage && environment.OCC_CHART_OPENSHELL_AUDIT === "true") {
    throw new Error("OpenShell network audit is not supported with managed OpenShell Sandboxes.");
  }
  if (bundledSandboxPackage && options.createSandboxDriver !== undefined) {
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
    effectiveComputeSelection(
      computeSelection,
      kubernetesCompute,
      environment.OCC_CHART_GATEWAY_ROUTING,
    ),
    "compute",
    computePackage?.implementation ?? bundledCompute.implementation,
    computePackage?.module ?? bundledCompute.module,
  );
  if (kubernetesCompute) {
    requirePublicOriginIsolation(
      (compute.configuration as unknown as KubernetesComputeDriverOptions).gatewayRouting,
      environment,
    );
  }
  const createOpenShellSandbox = (
    configuration: Readonly<Record<string, unknown>>,
    selection: OpenShellSandboxDriverSelection,
  ): ManagedOpenShellSandbox =>
    new ManagedOpenShellSandbox(
      configuration as unknown as OpenShellSandboxDriverOptions,
      selection,
    );
  const selectsOpenShellTokenService =
    tokenServiceSelection?.implementation === OpenShellTokenServiceDriver.implementation;
  let secret: SelectedDriverConfiguration | undefined;
  if (drivers.secret !== undefined) {
    const selection = object(drivers.secret, "drivers.secret");
    closed(selection, ["id", "configuration"], "drivers.secret");
    const bundledSecret =
      selection.id === "vault-kv-v2"
        ? { implementation: VaultSecretDriver.implementation, module: VaultSecretDriver }
        : { implementation: "occ/kubernetes-secret", module: KubernetesSecretDriver };
    secret = selected(selection, "secret", bundledSecret.implementation, bundledSecret.module);
    if (
      secret.definition === KubernetesSecretDriver &&
      environment.OCC_CHART_SECRET_STORE === "false"
    ) {
      throw new Error(
        "The Kubernetes Secret Driver requires installation.provisionSecretStore in the Helm chart.",
      );
    }
  } else if (!selectsOpenShellTokenService) {
    throw new Error("drivers.secret is required unless OpenShell TokenService is selected.");
  }
  const stockNamespace = resolveStockKubernetesNamespace({
    compute: compute.configuration,
    configured: configured.configuration,
    secret,
    kubernetesCompute,
    hasExternalConfiguration: configurationPackage !== undefined,
    hasCustomSandboxFactory: options.createSandboxDriver !== undefined,
    launcher,
    managedBox,
    environment,
  });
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
      !tokenServiceSelection ||
      options.createSandboxDriver !== undefined ||
      !isOpenShellGatewayEligible(openShellBackend)
    ) {
      throw new Error(
        "A preprovisioned Namespace requires single-cluster bundled Kubernetes and OpenShell Drivers with gateway routing.",
      );
    }
    preprovisionedNamespace = new PreprovisionedKubernetesNamespace(
      namespaceBinding,
      k.gatewayRouting,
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
          "drivers.compute.configuration.network.repositoryCredentials requires repository.nativeSender; remove it for other delivery modes.",
      },
    ]);
  }
  if (sandbox !== undefined && computePackage !== undefined) {
    throw new Error("drivers.sandbox requires the bundled Kubernetes Compute Driver.");
  }
  if (
    boxPackage &&
    (openShellBackend ||
      !kubernetesCompute ||
      (compute.configuration as unknown as KubernetesComputeDriverOptions).executionCluster !==
        undefined)
  ) {
    throw new Error(
      "The Strands Box Pod driver requires same-cluster Kubernetes Compute and a sandbox-only installation.",
    );
  }
  if (
    openShellBackend !== undefined &&
    (sandboxPackage !== undefined || openShellBackend.drivers.sandbox !== sandbox?.id)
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
  const openShellNetwork = kubernetesCompute
    ? (compute.configuration as unknown as KubernetesComputeDriverOptions)
    : undefined;
  const excludedCidrs =
    openShellNetwork?.network.excludedCidrs ??
    openShellNetwork?.runtime?.channelEgress?.excludedCidrs;
  if (bundledSandboxPackage && openShellBackend && kubernetesCompute && !excludedCidrs) {
    throw new InstallationFieldError([
      {
        path: "/drivers/compute/configuration/network/excludedCidrs",
        code: "REQUIRED",
        message:
          "OpenShell requires the protected Pod, Service and node CIDRs in Kubernetes Compute.",
      },
    ]);
  }
  // Members share one Gateway. A process-local mount must not change the installed Driver identity.
  const openShell =
    openShellBackend === undefined
      ? undefined
      : (options.createOpenShellBackend?.(openShellBackend) ??
        createOpenShellBackend(openShellBackend, {
          operatorMounted: operatorMounted !== "false",
          sandboxAddresses: openShellEndpointAddresses(excludedCidrs ?? []),
        }));
  let secretDriver: SecretDriver | undefined;
  if (secret?.definition === VaultSecretDriver) {
    secretDriver = new VaultSecretDriver(
      secret.configuration as unknown as VaultSecretDriverConfiguration,
      { id: secret.id },
    );
  } else if (secret) {
    secretDriver = new KubernetesSecretDriver(
      secret.configuration as unknown as KubernetesSecretDriverOptions,
      {
        id: secret.id,
        installationSecretNamespace: environment.OCC_INSTALLATION_SECRET_NAMESPACE,
        role: options.processRole,
      },
    );
  }
  let sandboxRegistration: InstalledDriver | undefined;
  let credentialDeliveryRegistration: InstalledDriver | undefined;
  let nativeCredentialDelivery: InstallationRuntimeDrivers["nativeCredentialDelivery"];
  const sandboxDriver: SandboxDriver | undefined = await (async () => {
    if (sandbox === undefined) {
      return undefined;
    }
    if (options.createSandboxDriver !== undefined) {
      if (credentialProxy) {
        throw new Error("drivers.credential_proxy is incompatible with the selected Sandbox.");
      }
      return validateCreatedSandboxDriver(options.createSandboxDriver(sandbox, openShell), sandbox);
    }
    if (boxPackage) {
      requireCompatibleProxy(sandbox.implementation, sandbox.configuredDriverId ?? sandbox.id);
      const kubernetes = compute.configuration as unknown as KubernetesComputeDriverOptions;
      if (!kubernetes.gatewayRouting) {
        throw new Error("Strands Box requires a single cluster with Gateway routing.");
      }
      const readiness = environment.OCC_CHART_STRANDS_BOX_WORKER_READINESS;
      if (readiness !== undefined && readiness !== "enabled") {
        throw new ChartListenerMismatchError(
          "Strands Box requires Helm strandsBox.workerReadiness and gatewayRouting.enabled to be true so the worker can read ReplicaSets and reach TCP 18791.",
          "drivers.sandbox.id",
        );
      }
      if (!kubernetes.network.excludedCidrs) {
        throw new InstallationFieldError([
          {
            path: "/drivers/compute/configuration/network/excludedCidrs",
            code: "REQUIRED",
            message:
              "Strands Box requires the protected Pod, Service and node CIDRs in Kubernetes Compute.",
          },
        ]);
      }
      const driver = new boxPackage.StrandsBoxSandboxDriver(
        sandbox.configuration as unknown as StrandsBoxOptions,
        {
          id: sandbox.id,
          managed: managedBox,
          excludedCidrs: kubernetes.network.excludedCidrs,
          authentication: kubernetes.authentication,
          dns: kubernetes.network.dns,
          routing: kubernetes.gatewayRouting,
          ...(sandboxNetworkPolicyDefaults && { sandboxNetworkPolicyDefaults }),
        },
      );
      if (credentialProxy) {
        const proxy = new StrandsBoxCredentialProxyDriver(driver);
        nativeCredentialDelivery = { kind: "strands-box", sandbox: driver, proxy };
        sandboxRegistration = new InstalledDriver(
          {
            ...sandbox,
            configuration: sandboxRegistrationConfiguration(
              sandbox.configuration,
              kubernetes.network.excludedCidrs,
            ),
          },
          {
            capabilities: { sandbox: driver, credential_proxy: proxy },
          },
        );
        credentialDeliveryRegistration = sandboxRegistration;
      }
      return driver;
    }
    if (sandboxPackage !== undefined) {
      requireCompatibleProxy(sandbox.implementation, sandbox.id);
      const external = await createExternalSandboxDriver(sandboxPackage.module, sandbox);
      if (!(external instanceof InstalledDriver)) {
        if (credentialProxy) {
          throw new Error("The selected Sandbox package does not provide Credential Proxy.");
        }
        return external;
      }
      loaded.externalOwner = external;
      sandboxRegistration = external;
      if (credentialProxy) {
        external.require("credential_proxy");
        credentialDeliveryRegistration = external;
      }
      return external.require("sandbox");
    }
    if (!openShell || !openShellBackend) {
      throw new Error(
        "The bundled OpenShell drivers.sandbox requires a backend entry with type openshell.",
      );
    }
    const driver = createOpenShellSandbox(sandbox.configuration, {
      id: sandbox.id,
      implementation: sandbox.implementation,
      backend: openShell,
      ...(excludedCidrs && { excludedCidrs }),
      ...(sandboxNetworkPolicyDefaults && { sandboxNetworkPolicyDefaults }),
    });
    if (credentialProxy && tokenServiceSelection) {
      const proxy = new OpenShellCredentialProxyDriver({
        ...credentialProxy,
        tokenServiceImplementation: tokenServiceSelection.implementation,
        backend: openShell,
        sandbox: driver,
      });
      nativeCredentialDelivery = { kind: "openshell", sandbox: driver, proxy };
      const configuration = {
        sandbox: sandboxRegistrationConfiguration(sandbox.configuration, excludedCidrs),
        backend: openShellBackend,
      };
      const shared = proxy.id === driver.id;
      credentialDeliveryRegistration = new InstalledDriver(
        { id: proxy.id, implementation: proxy.implementation, configuration },
        { capabilities: { ...(shared && { sandbox: driver }), credential_proxy: proxy } },
      );
      if (shared) {
        sandboxRegistration = credentialDeliveryRegistration;
      }
    }
    return driver;
  })();
  if (
    openShellBackend?.drivers.token_service !==
    (selectsOpenShellTokenService ? tokenServiceSelection?.id : undefined)
  ) {
    throw new Error(
      "The OpenShell Backend token_service member must match the selected OpenShell TokenService.",
    );
  }
  let openShellTokenServiceBackend: Backend<OpenShellGateway> | undefined;
  if (selectsOpenShellTokenService) {
    if (!openShell || !isOpenShellGatewayEligible(openShellBackend) || !kubernetesCompute) {
      throw new Error(
        "OpenShell TokenService requires a fixed authenticated TLS Gateway and Kubernetes Compute.",
      );
    }
    openShellTokenServiceBackend = openShell;
  }
  const repositoryBackend = backends.find((backend) => backend.type === "github");
  let repositoryRuntime;
  if (repoSelection !== undefined && repositoryBackend !== undefined) {
    if (repositoryBackend.configuration.registryPath === undefined) {
      if (
        repositoryDeliveryMode !== "token-service" ||
        configuration.repositoryNetworkPolicyCeiling !== undefined
      ) {
        throw new Error(
          "Live GitHub policy requires TokenService delivery and no configured repository network ceiling.",
        );
      }
      const supportsGitHubApi =
        tokenServiceId === "occ" &&
        (nativeCredentialDelivery?.kind === "openshell" ||
          nativeCredentialDelivery?.kind === "strands-box");
      repositoryRuntime = composeLiveRepositoryPolicy(
        { backend: repositoryBackend, selection: repoSelection },
        supportsGitHubApi,
      );
    } else if (nativeRepositorySelection !== undefined) {
      const { composeRepositoryAccess } = await import("./repository-credentials/platform.ts");
      repositoryRuntime = await composeRepositoryAccess(
        { backend: repositoryBackend, selection: repoSelection },
        nativeRepositorySelection,
      );
    } else {
      repositoryRuntime = await loadRepositoryPolicy(
        { backend: repositoryBackend, selection: repoSelection },
        { allowNameOnlyNativeRepositories: repositoryDeliveryMode === "token-service" },
      );
      if (
        tokenServiceId === "openshell" &&
        repositoryRuntime.repositoryRegistry.repositories.some((entry) => !entry.repositoryId)
      ) {
        throw new Error(
          "OpenShell requires the full repository name and numeric repositoryId for each GitHub registry entry.",
        );
      }
    }
  }
  const credentialProxySelection =
    credentialProxy && credentialDeliveryRegistration
      ? ({
          id: credentialDeliveryRegistration.ref.id,
          implementation: credentialDeliveryRegistration.ref.implementation,
          ...(credentialProxy.id === credentialDeliveryRegistration.ref.id
            ? {}
            : { configuredDriverId: credentialProxy.id }),
          configuration: {},
          definition: {
            configurationSchema: { type: "object", properties: {}, additionalProperties: false },
            validateConfiguration: () => [],
          },
          startupConfiguration: {},
        } satisfies SelectedDriverConfiguration)
      : undefined;
  const installation = Object.freeze({
    occ: Object.freeze({ cluster }),
    ...(sandboxNetworkPolicyCeiling === undefined ? {} : { sandboxNetworkPolicyCeiling }),
    ...(sandboxNetworkPolicyDefaults && { sandboxNetworkPolicyDefaults }),
    ...(repositoryNetworkPolicyCeiling === undefined ? {} : { repositoryNetworkPolicyCeiling }),
    ...(iamSettings === undefined ? {} : { iam: iamSettings }),
    presets: Object.freeze({ includeDefaults }),
    logging,
    ...(observability === undefined ? {} : { observability }),
    ...(runtime === undefined ? {} : { runtime }),
    backend: backends,
    ...(repoSelection === undefined ? {} : { repository: repoSelection }),
    drivers: Object.freeze({
      configuration: configured,
      iam,
      compute,
      ...(secret && { secret }),
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(credentialProxySelection === undefined
        ? {}
        : { credential_proxy: credentialProxySelection }),
      ...(tokenServiceSelection === undefined ? {} : { token_service: tokenServiceSelection }),
      plugin: plugins.map(({ config }) => config),
      platform: platformDrivers.map((d) => d.registration),
      channel: channels,
      ...(serviceAccount === undefined ? {} : { service_account: serviceAccount }),
    }),
  });
  const configurationDriver =
    configurationPackage === undefined
      ? new KubernetesConfigurationDriver(
          configured.configuration as unknown as KubernetesConfigurationDriverOptions,
          {
            id: configured.id,
            implementation: configured.implementation,
            preprovisionedNamespace,
            stockNamespace,
          },
        )
      : createExternalDriver(configurationPackage.module, configured, "configuration");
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
  const tracing = observability?.tracing;
  if (tracing !== undefined && (computePackage !== undefined || sshCompute)) {
    throw new Error("observability.tracing requires bundled Kubernetes Compute.");
  }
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
    if (
      tracing !== undefined &&
      (kubernetes.runtime === undefined || kubernetes.executionCluster !== undefined)
    ) {
      throw new Error(
        "observability.tracing requires a single-cluster Kubernetes Gateway runtime.",
      );
    }
    const traceCa = tracing?.caConfigMap;
    if (traceCa !== undefined && traceCa !== environment.OCC_TRACE_CA_CONFIG_MAP) {
      throw new Error(
        "observability.tracing.receiver.caConfigMap must match the mounted tracing.caConfigMap Helm value.",
      );
    }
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
      platformPolicy: configuration.platformPolicy,
      lookupGatewayExtension: (registrationId, extensionId, sha256) =>
        platformDrivers
          .find((driver) => driver.id === registrationId)
          ?.lookupGatewayExtension(extensionId, sha256),
      channelDrivers,
      // Admission sizes the same Gateway document without the worker's enrollment credentials.
      gatewayRuntimeAuditEnabled: privateGatewayRuntimeAudit,
      ...(tracing === undefined
        ? {}
        : {
            gatewayTracing: {
              sampleRate: tracing.sampleRate,
              receiver: tracing.receiver,
              ...(traceCa === undefined
                ? {}
                : { ca: await readPublicCaBundle("/etc/openclaw/trace-ca/ca.crt") }),
            },
          }),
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
      ...(credentialDeliveryRegistration === undefined ? {} : { credentialDeliveryRegistration }),
      ...(repositoryDeliveryMode === "native" && { preparedRepositoryIngress: true }),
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
  const sandboxOwner = sandboxRegistration ?? sandboxDriver;
  const sandboxCleanupIdentity: NamespaceLifecycleHooks["cleanupIdentity"] =
    openShellBackend?.drivers.sandbox === undefined
      ? undefined
      : ({ namespace, signal }) =>
          workspaceCleanupIdentity("sandbox", openShellBackend.id, async () => {
            // A Sandbox-only Gateway can be provisioned during setup and gone during cleanup.
            // Pin its address without requiring new permissions or contacting it before setup.
            const gateway = selectsOpenShellTokenService
              ? { store: await OpenShellTokenServiceDriver.readStoreIdentity(openShell!, signal) }
              : {
                  endpoint: openShellGatewayEndpoint(
                    openShellBackend.configuration,
                    namespace.name,
                  ),
                };
            return { namespace, gateway };
          });
  const namespaceLifecycleBindings =
    sandboxDriver === undefined || sandboxOwner?.namespaceLifecycleHooks !== undefined
      ? []
      : [
          sandboxNamespaceLifecycleBinding(
            computeDriver,
            sandboxDriver,
            sandboxOwner!,
            sandboxCleanupIdentity,
          ),
        ];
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
    platformDrivers,
    channelDrivers,
    defaultPresets: Object.freeze(defaultPresets),
    shadowedDefaultPresets: Object.freeze(shadowedDefaultPresets),
    bundledPresetVersions,
    installation,
    computeDriver,
    ...(privateGatewayRuntimeAudit ? { privateGatewayRuntimeAudit } : {}),
    namespaceLifecycleBindings,
    configurationDriver,
    ...(secretDriver && { secretDriver }),
    ...(sandboxDriver === undefined ? {} : { sandboxDriver }),
    ...(sandboxRegistration === undefined ? {} : { sandboxRegistration }),
    ...(credentialDeliveryRegistration === undefined ? {} : { credentialDeliveryRegistration }),
    ...(nativeCredentialDelivery === undefined ? {} : { nativeCredentialDelivery }),
    ...(openShellTokenServiceBackend === undefined ? {} : { openShellTokenServiceBackend }),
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
  });
}

async function loadBundledOpenShellSandboxDriver(): Promise<DriverImplementation> {
  const modulePath = "../drivers/sandbox/openshell/driver.ts";
  let imported: unknown;
  try {
    imported = await import(modulePath);
  } catch {
    throw new Error("drivers.sandbox selects unavailable bundled OpenShell Sandbox Driver.");
  }
  const module = object(imported, "drivers.sandbox bundled OpenShell exports");
  if (
    typeof module.validateConfiguration !== "function" ||
    typeof module.configurationSchema !== "object" ||
    module.configurationSchema === null
  ) {
    throw new Error("drivers.sandbox bundled OpenShell module is not a valid Driver package.");
  }
  return module as unknown as DriverImplementation;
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
