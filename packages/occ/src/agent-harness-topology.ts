import {
  admitLoggingConfiguration,
  type ComputeDriver,
  type CredentialSource,
  type ModelProvider,
  type Configuration,
  type HarnessAuthBinding,
  type PlannedModelAuth,
  type HarnessDescriptor,
  type HarnessExecutionMode,
  type LoggingLevel,
  type OpenClawConfigurationDocument,
  type PluginDesiredState,
  type PluginDriver,
  type RepositoryAccess,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
} from "@openclaw-enterprise/contracts";
import { availableInNamespace } from "./resource-scope.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import { asRecord } from "@openclaw-enterprise/utils";
import {
  codexRunsPrimaryModel,
  requireFallbackProviders,
  resolveConfiguredHarness,
  resolveModelProvider,
  type ConfiguredHarness,
  type ModelPolicyAgent,
} from "./configured-harness.ts";
import {
  ComputeGatewaySettingError,
  ComputeProvisioningRefusedError,
  ComputeRepositoryCredentialsUnsupportedError,
  ConfigurationHarnessError,
  DEDICATED_OPENCLAW_SANDBOX_REQUIRED,
  DedicatedOpenClawSandboxError,
  DependencyUnavailableError,
  NativeWorkerSupportError,
  ResourceStateConflictError,
  SandboxRepositoryRecipientUnverifiedError,
} from "./errors.ts";
import { withAgentIdentityName } from "./openclaw-roster.ts";
import { admitGatewaySecurityDefaults } from "./gateway-security-defaults.ts";
import {
  freezeConfigurationValues,
  refuseStoredConfigurationSettings,
} from "./configuration-settings.ts";
import {
  provisionsDedicatedOpenClaw,
  type NativeWorkerSupportSource,
} from "./native-worker-support.ts";

import {
  requireCredentialDelivery,
  type CredentialDeliveryPolicy,
} from "./agent-credential-delivery.ts";

interface AgentHarnessTopologyDependencies {
  readonly credentialPolicy: CredentialDeliveryPolicy;
  readonly sandboxDriver: () => SandboxDriver | undefined;
  readonly selectedCompute: () => ComputeDriver | undefined;
  readonly validatePluginPlacement: (
    driver: PluginDriver,
    plugins: PluginDesiredState | undefined,
    harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
    stagedPluginIds?: ReadonlySet<string>,
  ) => void;
  readonly validateRepositoryBrokerNetworkProxy: (
    harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
    values: Readonly<OpenClawConfigurationDocument>,
    sandbox: SandboxDriver | undefined,
  ) => void;
  readonly loggingLevel: LoggingLevel;
}

export type HarnessResolver = (
  harnessId: string,
  executionMode: HarnessExecutionMode,
) => HarnessDescriptor | undefined;

/** Product names for Harness ids that appear in caller-facing refusals. */
const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = Object.freeze({
  codex: "Codex",
  openclaw: "OpenClaw",
});

// Agent save and deploy admission apply these rules to the same pair, with the same message.
export function requireSandboxExecutionMode(
  sandbox: SandboxDriver | undefined,
  executionMode: HarnessExecutionMode,
): void {
  if (sandbox !== undefined && executionMode !== "dedicated") {
    throw new ConfigurationHarnessError(
      `The selected Sandbox Driver supports only dedicated Harness execution; this Agent uses ${executionMode} execution. Set executionMode to dedicated.`,
    );
  }
}

export function requireSandboxOpenClawMode(
  sandbox: SandboxDriver | undefined,
  executionMode: HarnessExecutionMode,
): void {
  if (sandbox === undefined) {
    return;
  }
  const support = sandbox.supportsHarnessExecutionMode.openclaw[executionMode];
  if (!support.supported) {
    throw new ConfigurationHarnessError(
      support.reason ??
        `The selected Sandbox Driver does not support ${executionMode} OpenClaw execution. Select a supported Harness or ask an operator to change the Sandbox Driver.`,
    );
  }
}

/**
 * The Installation's approved Harness for the Configuration's runtime and the Agent's execution
 * mode, or undefined when none is approved. A Harness approved only for the other mode is a
 * request the caller can fix, not a missing dependency.
 */
export function resolveAgentHarness(
  resolveHarness: HarnessResolver,
  configuredHarnessId: string,
  executionMode: HarnessExecutionMode,
): HarnessDescriptor | undefined {
  const approvedHarness = resolveHarness(configuredHarnessId, executionMode);
  const otherMode = executionMode === "dedicated" ? "embedded" : "dedicated";
  if (
    approvedHarness === undefined &&
    resolveHarness(configuredHarnessId, otherMode)?.id === configuredHarnessId
  ) {
    const harnessName = HARNESS_DISPLAY_NAMES[configuredHarnessId] ?? configuredHarnessId;
    throw new ConfigurationHarnessError(
      `The Configuration selects the ${harnessName} Harness, which needs ${otherMode} execution; this Agent uses ${executionMode} execution. Change the Agent's execution mode or its Configuration.`,
    );
  }
  return approvedHarness;
}

// Whether the Configuration selects a model for the default or any roster entry.
export function selectsModel(values: Readonly<OpenClawConfigurationDocument>): boolean {
  const agents = asRecord(values.agents);
  return [asRecord(agents?.defaults), ...Object.values(asRecord(agents?.entries) ?? {})].some(
    (entry) => asRecord(entry)?.model !== undefined,
  );
}

// A Driver names unsupported Configuration content the caller owns; keep that message. Other
// refusals get this fixed text; the caller is already authorized for the Agent.
export function validateAgentHarnessAuth(
  compute: ComputeDriver,
  ...input: Parameters<NonNullable<ComputeDriver["validateHarnessAuth"]>>
): void {
  if (compute.validateHarnessAuth === undefined) {
    throw new DependencyUnavailableError(
      "The selected Compute Driver does not support Harness authentication bindings.",
    );
  }
  try {
    compute.validateHarnessAuth(...input);
  } catch (error) {
    if (error instanceof ConfigurationHarnessError) {
      throw error;
    }
    throw new ResourceStateConflictError(
      "The selected Compute Driver cannot deliver this Harness authentication binding to the configured model and topology.",
    );
  }
}

export function validateRepositoryTopology(
  compute: ComputeDriver,
  harness: RevisionHarnessDescriptor,
  sandboxDriverId: string | undefined,
): void {
  if (compute.validateRepositoryCredentials === undefined) {
    throw new ComputeRepositoryCredentialsUnsupportedError();
  }
  try {
    compute.validateRepositoryCredentials(harness, sandboxDriverId);
  } catch (error) {
    throw new ResourceStateConflictError(
      error instanceof SandboxRepositoryRecipientUnverifiedError
        ? error.message
        : "The selected Compute Driver cannot deliver repository credentials to this Harness topology.",
    );
  }
}

// Preserve the Driver's diagnostic for unsupported Configuration settings.
export function validateWorkspaceSetupTopology(
  compute: ComputeDriver,
  harness: RevisionHarnessDescriptor,
  configuration: Readonly<OpenClawConfigurationDocument>,
  sandboxDriverId: string | undefined,
): void {
  try {
    compute.validateWorkspaceSetup?.(harness, configuration, sandboxDriverId);
  } catch (error) {
    if (error instanceof ConfigurationHarnessError) {
      throw error;
    }
    throw new ResourceStateConflictError(
      sandboxDriverId === undefined
        ? "The selected Compute Driver cannot deliver initial workspace files to this Agent."
        : "The selected Compute Driver cannot deliver initial workspace files to a Harness in the selected Sandbox. Use an Agent without initialWorkspaceFiles.",
    );
  }
}

// Preserve errors for a named setting or unavailable Driver. Other refusals are permanent.
export function validateComputeAgentProvisioning(
  compute: ComputeDriver,
  executionMode: HarnessExecutionMode,
  configuration: Readonly<OpenClawConfigurationDocument>,
): void {
  try {
    compute.validateAgentProvisioning?.({ executionMode, configuration });
  } catch (error) {
    if (
      error instanceof DependencyUnavailableError ||
      error instanceof ComputeGatewaySettingError
    ) {
      throw error;
    }
    throw new ComputeProvisioningRefusedError(error);
  }
}

export function requireDedicatedNativeSupport(
  harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
  sandbox: SandboxDriver | undefined,
  nativeWorkers: NativeWorkerSupportSource | undefined,
  {
    runtimeImage = true,
    stored = false,
    configuration,
  }: {
    readonly runtimeImage?: boolean;
    readonly stored?: boolean;
    readonly configuration?: Readonly<OpenClawConfigurationDocument>;
  } = {},
): void {
  if (harness.id !== "openclaw" || harness.mode !== "dedicated") {
    return;
  }
  if (runtimeImage && nativeWorkers === undefined) {
    throw new NativeWorkerSupportError();
  }
  if (!provisionsDedicatedOpenClaw(sandbox)) {
    // Persisted provisioning work can retry when the required Driver returns.
    if (stored) {
      throw new DependencyUnavailableError(DEDICATED_OPENCLAW_SANDBOX_REQUIRED);
    }
    throw new DedicatedOpenClawSandboxError(
      configuration !== undefined && codexRunsPrimaryModel(configuration),
    );
  }
}

/**
 * Whether an OpenClaw Agent in this execution mode passes both save and deploy admission on this
 * Installation shape: true, or the refusal. It runs admission's own checks, so the Installation
 * capability built from it cannot disagree with them (#2670).
 */
export function admitsOpenClawExecutionMode(
  sandbox: SandboxDriver | undefined,
  executionMode: HarnessExecutionMode,
  nativeWorkers: NativeWorkerSupportSource | undefined,
): true | Error {
  try {
    requireSandboxExecutionMode(sandbox, executionMode);
    requireDedicatedNativeSupport({ id: "openclaw", mode: executionMode }, sandbox, nativeWorkers);
    requireSandboxOpenClawMode(sandbox, executionMode);
    return true;
  } catch (error) {
    if (
      error instanceof ConfigurationHarnessError ||
      error instanceof NativeWorkerSupportError ||
      error instanceof DedicatedOpenClawSandboxError
    ) {
      return error;
    }
    throw error;
  }
}

/**
 * The Agent a model policy refusal offers runtimes for: a dedicated Agent cannot run OpenClaw
 * where the Installation does not list dedicated OpenClaw (openClawExecutionModes), so its
 * refusals offer codex alone where Codex runs the model (finding 3036). With the deploy route's
 * `resolveHarness`, an embedded Agent cannot run Codex where the Installation approves the Codex
 * Harness only for dedicated execution (resolveAgentHarness refuses it), so its refusals offer
 * openclaw alone, or name the next step on a codex/<model> model (finding 3037). Callers without
 * that resolver (Agent provisioning, which Kubernetes Compute admits only for dedicated Agents,
 * and saved-Agent plugin discovery) keep every offer. Read only to word a refusal: an
 * unavailable Sandbox Driver keeps every offer too, and admission refuses it later.
 */
export function createModelPolicyAgent(
  sandboxDriver: () => SandboxDriver | undefined,
  nativeWorkers: NativeWorkerSupportSource | undefined,
) {
  return function modelPolicyAgent(
    executionMode: HarnessExecutionMode,
    resolveHarness?: HarnessResolver,
  ): ModelPolicyAgent {
    return {
      codexRuns: () =>
        executionMode !== "embedded" ||
        resolveHarness?.("codex", "embedded")?.id === "codex" ||
        resolveHarness?.("codex", "dedicated")?.id !== "codex",
      openclawRuns: () => {
        if (executionMode !== "dedicated") {
          return true;
        }
        let sandbox: SandboxDriver | undefined;
        try {
          sandbox = sandboxDriver();
        } catch (error) {
          if (error instanceof DependencyUnavailableError) {
            return true;
          }
          throw error;
        }
        return admitsOpenClawExecutionMode(sandbox, executionMode, nativeWorkers) === true;
      },
    };
  };
}

// Validate the effective settings before adding the default display name
// so refusals refer to the roster the Configuration owner supplied.
export function agentRuntimeConfiguration(
  values: Readonly<OpenClawConfigurationDocument>,
  harness: RevisionHarnessDescriptor,
  compute: ComputeDriver,
  sandbox: SandboxDriver | undefined,
  loggingLevel: LoggingLevel,
): {
  readonly values: Readonly<OpenClawConfigurationDocument>;
  forRevision(name: string): Readonly<OpenClawConfigurationDocument>;
} {
  if (harness.id === "openclaw") {
    requireSandboxOpenClawMode(sandbox, harness.mode);
  }
  const sandboxConfiguration =
    sandbox?.configureAgent !== undefined
      ? freezeConfigurationValues(
          sandbox.configureAgent(freezeConfigurationValues(values), harness),
        )
      : values;
  const securedConfiguration = admitGatewaySecurityDefaults(sandboxConfiguration);
  const effective = freezeConfigurationValues(
    compute.runtimeLogging === "driver"
      ? securedConfiguration
      : admitLoggingConfiguration(securedConfiguration, loggingLevel),
  );
  return {
    values: effective,
    forRevision: (name) => freezeConfigurationValues(withAgentIdentityName(effective, name)),
  };
}

/** Match the approved credential by template identity, even when two templates allow the same host. */
export async function selectedModelProvider(
  state: Pick<PlatformReadView, "modelProviders">,
  namespaceId: string,
  id: string | undefined,
  source: Readonly<CredentialSource> | undefined,
  plannedApiKey = false,
) {
  if (id === undefined) {
    return undefined;
  }
  const provider = await state.modelProviders.findModelProvider(id);
  if (!provider || !availableInNamespace(provider, namespaceId)) {
    throw new ResourceStateConflictError("The selected Model Provider is unavailable.");
  }
  if (
    !plannedApiKey &&
    (source?.type !== "static" || source.connectionTemplateId !== provider.connectionTemplateId)
  ) {
    throw new ResourceStateConflictError(
      "Choose a static Credential Source created from the selected Model Provider's Connection Template.",
    );
  }
  return provider;
}

export function renderNamedModelProvider(
  compute: ComputeDriver,
  provider: Readonly<ModelProvider> | undefined,
  harness: RevisionHarnessDescriptor,
  { modelIds, values }: ConfiguredHarness,
) {
  if (!provider) {
    return undefined;
  }
  if (Object.keys(harness.overrides ?? {}).length) {
    throw new ResourceStateConflictError(
      "A named Model Provider cannot be combined with a Harness override.",
    );
  }
  if (!compute.renderModelProvider) {
    throw new ResourceStateConflictError(
      "The selected Compute Driver does not support named Model Providers.",
    );
  }
  return compute.renderModelProvider(resolveModelProvider(provider, modelIds), harness, values);
}

export function createSavedAgentTopologyValidator(dependencies: AgentHarnessTopologyDependencies) {
  async function validateSavedAgentTopology(
    resolveHarness: HarnessResolver | undefined,
    agent: {
      readonly executionMode: HarnessExecutionMode;
      readonly harnessAuth: HarnessAuthBinding | PlannedModelAuth | null | undefined;
      readonly modelProvider?: Readonly<ModelProvider> | undefined;
      readonly development?: boolean | undefined;
      readonly repositoryAccess: RepositoryAccess | undefined;
      readonly workspaceSetup: boolean;
      readonly plugins: PluginDesiredState | undefined;
      readonly pluginDriver: PluginDriver | undefined;
      readonly stagedPluginIds?: ReadonlySet<string>;
    },
    readConfiguration: () => Promise<Readonly<Configuration>>,
  ): Promise<void> {
    const sandbox = dependencies.sandboxDriver();
    requireSandboxExecutionMode(sandbox, agent.executionMode);
    const auth = agent.harnessAuth;
    const delivery =
      agent.executionMode === "dedicated"
        ? dependencies.credentialPolicy.dedicatedModelDelivery?.(sandbox)
        : undefined;
    if (agent.development !== undefined) {
      requireCredentialDelivery(
        dependencies.credentialPolicy,
        sandbox,
        {
          executionMode: agent.executionMode,
          harnessAuth: auth?.method === "planned" ? { method: "credential_source" } : auth,
        },
        agent.development,
      );
    }
    if (
      auth?.method === "planned" &&
      auth.loginMode === "codex_pat" &&
      delivery === "interceptor"
    ) {
      throw new ResourceStateConflictError("The stock interceptor requires a static API key.");
    }
    const compute = dependencies.selectedCompute();
    if (resolveHarness === undefined || compute === undefined) {
      return;
    }
    const configuration = await readConfiguration();
    // Apply deployment's rules when a draft uses a stored Configuration.
    refuseStoredConfigurationSettings(configuration.values);
    // Credential enrollment precedes model selection when the provider has no default.
    // The draft has already checked the template. Save and deploy resolve the selected model.
    if (agent.modelProvider && auth?.method === "planned" && !selectsModel(configuration.values)) {
      return;
    }
    let configured: ConfiguredHarness;
    try {
      configured = resolveConfiguredHarness(configuration.values);
    } catch (error) {
      // Deployment reports an unsupported Harness. Save still rejects fallbacks
      // on another provider by name.
      if (error instanceof ConfigurationHarnessError && !agent.modelProvider) {
        requireFallbackProviders(configuration.values);
        return;
      }
      throw error;
    }
    const approved = resolveAgentHarness(resolveHarness, configured.harnessId, agent.executionMode);
    if (approved?.id !== configured.harnessId) {
      return;
    }
    const harness = Object.freeze({ ...approved, mode: agent.executionMode });
    if (agent.pluginDriver) {
      dependencies.validatePluginPlacement(
        agent.pluginDriver,
        agent.plugins,
        harness,
        agent.stagedPluginIds,
      );
    }
    const resolved = renderNamedModelProvider(compute, agent.modelProvider, harness, configured);
    const { values } = agentRuntimeConfiguration(
      resolved?.values ?? configuration.values,
      harness,
      compute,
      sandbox,
      dependencies.loggingLevel,
    );
    // A draft can omit the model or its managed routes. Deployment checks the
    // exact managed Source and routes together. Direct logins can check placement now.
    const check =
      auth?.method === "credential_source" && (delivery !== "proxy" || resolved !== undefined)
        ? { method: "planned" as const }
        : auth;
    if (
      (check?.method === "runtime" || check?.method === "planned") &&
      selectsModel(configuration.values) &&
      compute.validateHarnessAuth !== undefined
    ) {
      validateAgentHarnessAuth(compute, harness, check, values, null);
    }
    if (
      agent.repositoryAccess?.repositories.length &&
      compute.validateRepositoryCredentials !== undefined
    ) {
      validateRepositoryTopology(compute, harness, sandbox?.id);
      dependencies.validateRepositoryBrokerNetworkProxy(harness, values, sandbox);
    }
    if (agent.workspaceSetup) {
      validateWorkspaceSetupTopology(compute, harness, values, sandbox?.id);
    }
  }

  return validateSavedAgentTopology;
}

export const GATEWAY_MANAGED_MODE_UNSUPPORTED =
  "Agent setting gatewayManagedMode is not supported by the selected Compute Driver.";
