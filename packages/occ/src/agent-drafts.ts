import { isDeepStrictEqual } from "node:util";
import {
  describePluginBindings,
  selectedPluginBindings,
  pluginSourceIds,
  validatePluginRequestAuthority,
} from "./plugin-credential-bindings.ts";
import type { IAMPolicyOperations } from "./iam-policy-operations.ts";
import {
  storedSecretBindings,
  rejectCrossNamespaceSecretSources,
} from "./configuration-operations.ts";
import {
  isName,
  type PlannedModelAuth,
  normalizeInitialWorkspaceFiles,
  normalizeOpenClawConfigEnvironmentKey,
  normalizeWorkspaceDefaultsId,
  type Agent,
  type AgentNetworkProxy,
  type AgentCredentialSourceBinding,
  type BackendRef,
  type Configuration,
  type ConfigurationDriver,
  type CredentialSource,
  type HarnessAuthBinding,
  type HarnessExecutionMode,
  type InitialWorkspaceFiles,
  type PluginReleaseMap,
  type Namespace,
  type OpenClawConfigurationDocument,
  type PluginApprovers,
  type PluginDesiredState,
  type PluginDriver,
  type RepositoryAccess,
  type ResourceRef,
  type SecretBindings,
  type ComputeDriver,
} from "@openclaw-enterprise/contracts";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import {
  assertHarnessSourceListed,
  parseAgentCredentialSources,
  type AgentCredentialAccess,
} from "./agent-credential-access.ts";
import {
  GATEWAY_MANAGED_MODE_UNSUPPORTED,
  type HarnessResolver,
  type createSavedAgentTopologyValidator,
} from "./agent-harness-topology.ts";
import {
  normalizeAgentPlugins,
  normalizeAgentPluginApprovers,
  pluginOwner,
  validatePluginCredentialSources,
  type createAgentPluginValidation,
} from "./agent-plugin-validation.ts";
import { freezeConfigurationValues } from "./configuration-settings.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { normalizeGatewayManagedMode, validExecutionMode } from "./agent-provisioning.ts";
import {
  AGENT_NAME_CONFLICT,
  AgentCredentialSourceBindingError,
  AgentDeletingError,
  ConfigurationGenerationConflictError,
  QualifiedAuthorizationDeniedError,
  ResourceStateConflictError,
  ScopeViolationError,
  ConfigurationHarnessError,
} from "./errors.ts";
import {
  admitNetworkProxy,
  requestNetworkProxy,
  type createNetworkProxySourceAuthorization,
} from "./agent-network-proxy.ts";
import { harnessAuthBinding, type createHarnessAuthOperations } from "./harness-auth.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type {
  RepositoryStandingApprovalChange,
  createRepositoryPolicyOperations,
} from "./repository-policy.ts";
import { exactNamespace, lockNamespace, namespaceIdentity } from "./resource-scope.ts";
import { normalizeRequestSecretBindings } from "./agent-provisioning.ts";

type ConfigurationRecord = NonNullable<
  Awaited<ReturnType<PlatformReadView["configurations"]["findConfiguration"]>>
>;

export interface AgentConfigurationPreparation {
  readonly expectedGeneration: number;
  readonly prepare: (
    agent: Pick<Agent, "id" | "namespaceId">,
    values: Readonly<OpenClawConfigurationDocument>,
  ) => Readonly<OpenClawConfigurationDocument>;
}

interface AgentDraftDependencies {
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority">;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact">;
  readonly harnessAuth: Pick<
    ReturnType<typeof createHarnessAuthOperations>,
    "authorizeBoundHarnessAuth" | "authorizeHarnessAuthSource"
  >;
  readonly repositoryPolicy: Pick<
    ReturnType<typeof createRepositoryPolicyOperations>,
    | "repositorySettings"
    | "reconcileAgentBindings"
    | "validateRepositoryClientSelection"
    | "reviewRepositoryDraft"
    | "lockLiveReview"
    | "usesLiveGitHubPolicy"
  >;
  readonly validateSavedAgentTopology: ReturnType<typeof createSavedAgentTopologyValidator>;
  readonly pluginDrivers: () => readonly PluginDriver[];
  readonly validateAgentPlugins: ReturnType<
    typeof createAgentPluginValidation
  >["validateAgentPlugins"];
  readonly guardAgentProvisioning: (
    state: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
  ) => Promise<void>;
  readonly guardProvisioningConfiguration: (
    state: PlatformReadView,
    namespaceId: string,
    id: string,
  ) => Promise<void>;
  readonly backendId: (value: BackendRef | undefined, preserve?: BackendRef) => BackendRef;
  readonly credentialAccess: Pick<
    AgentCredentialAccess,
    | "selectedModelProvider"
    | "authorizeBoundCredentialSources"
    | "authorizeAgentCredentialSources"
    | "authorizePluginCredentialSources"
    | "savedStagedPluginIds"
    | "grantSelectedPluginSources"
  >;
  readonly authorizeBindings: (
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    bindings: SecretBindings,
  ) => Promise<unknown>;
  readonly configurationDriver: () => ConfigurationDriver;
  readonly validateConfigurationContent: (
    values: OpenClawConfigurationDocument,
    bindings: SecretBindings | undefined,
  ) => void;
  readonly savedConfigurationReader: (
    record: ConfigurationRecord,
  ) => () => Promise<Readonly<Configuration>>;
  readonly updatePreparedConfiguration: (
    principalId: string,
    input: {
      namespaceId: string;
      configurationId: string;
      expectedGeneration: number;
      values: Readonly<OpenClawConfigurationDocument>;
    },
  ) => Promise<Readonly<Configuration>>;
  readonly installationId: string;
  readonly platformDrivers: (
    ids: readonly string[],
  ) => readonly import("@openclaw-enterprise/contracts").PlatformBinding[];
  readonly selectedCompute: () => ComputeDriver | undefined;
  readonly authorizeNetworkProxySource: ReturnType<typeof createNetworkProxySourceAuthorization>;
  readonly refuseRepositoryNetworkOverlap: (
    principalId: string,
    policy: Awaited<ReturnType<PlatformReadView["sandboxPolicies"]["find"]>>,
  ) => Promise<void>;
  readonly bindCreator: IAMPolicyOperations["bindCreator"];
  readonly nextAgentId: () => string;
  readonly timestamp: () => string;
}

export interface CreateAgentInput {
  readonly modelProviderId?: string;
  readonly initialWorkspaceFiles?: InitialWorkspaceFiles;
  readonly workspaceDefaultsId?: string;
  readonly namespaceId: string;
  readonly name: string;
  readonly configurationId: string;
  readonly backendId?: string | null;
  readonly harnessAuth?: HarnessAuthBinding | null;
  readonly credentialSources?: readonly AgentCredentialSourceBinding[];
  readonly executionMode?: HarnessExecutionMode;
  readonly gatewayManagedMode?: boolean;
  readonly platformDrivers?: readonly string[];
  readonly networkProxy?: AgentNetworkProxy;
  readonly plugins?: PluginDesiredState;
  readonly pluginApprovers?: PluginApprovers;
  readonly repositoryAccess?: RepositoryAccess;
}

/** Create Agent's preflight input: an Agent create body with its Configuration inline, unsaved. */
export interface ValidateAgentCreateInput {
  readonly modelProviderId?: string;
  /** Omit to check only the draft. A Boolean also checks the proposed deployment. */
  readonly development?: boolean;
  readonly namespaceId: string;
  /** The name Agent create will use; absent skips the duplicate-name check. */
  readonly name?: string;
  readonly configuration: {
    readonly kind: "agent";
    readonly values: Readonly<OpenClawConfigurationDocument>;
    /**
     * The Secret bindings the caller will save with these values. Their Secrets are not read;
     * absent skips the check that each channel credential reference has a binding.
     */
    readonly secretBindings?: SecretBindings;
  };
  readonly initialWorkspaceFiles?: InitialWorkspaceFiles;
  readonly executionMode?: HarnessExecutionMode;
  readonly gatewayManagedMode?: boolean;
  readonly platformDrivers?: readonly string[];
  readonly networkProxy?: AgentNetworkProxy;
  readonly plugins?: PluginDesiredState;
  readonly pluginApprovers?: PluginApprovers;
  readonly harnessAuth?: HarnessAuthBinding | { readonly method: "api_key" | "codex_pat" } | null;
}

export interface UpdateAgentInput {
  readonly modelProviderId?: string | null;
  readonly expectedRepositoryAssignmentVersion?: string;
  readonly repositoryStandingApproval?: RepositoryStandingApprovalChange;
  readonly namespaceId: string;
  readonly agentId: string;
  readonly configurationId?: string;
  readonly backendId?: string | null;
  readonly harnessAuth?: HarnessAuthBinding | null;
  /** Replaces the Agent's non-model sources; an empty list removes them. */
  readonly credentialSources?: readonly AgentCredentialSourceBinding[];
  readonly executionMode?: HarnessExecutionMode;
  readonly gatewayManagedMode?: boolean;
  readonly platformDrivers?: readonly string[];
  readonly networkProxy?: AgentNetworkProxy | null;
  readonly plugins?: PluginDesiredState;
  readonly pluginApprovers?: PluginApprovers | null;
  readonly repositoryAccess?: RepositoryAccess;
}

function versionRepositoryAssignment(
  access: RepositoryAccess | undefined,
  previous?: RepositoryAccess,
): RepositoryAccess | undefined {
  if (!access?.githubInstallationId) {
    return access;
  }
  const { assignmentVersion, ...previousAccess } = previous ?? {};
  return {
    ...access,
    assignmentVersion:
      assignmentVersion && isDeepStrictEqual(previousAccess, access)
        ? assignmentVersion
        : crypto.randomUUID().replaceAll("-", ""),
  };
}

export async function refuseTakenAgentName(
  state: Pick<PlatformReadView, "agents">,
  namespaceId: string,
  name: string,
): Promise<void> {
  if (await state.agents.hasAgentNamed(namespaceId, name)) {
    throw new ResourceStateConflictError(AGENT_NAME_CONFLICT);
  }
}

/**
 * Name gatewayManagedMode in denials for disabling it at creation or changing a saved mode.
 * The worker applies the same rule to the accepted plan.
 */
export async function authorizeGatewayManagedModeChange(
  authority: Pick<ControllerAuthority, "authorize">,
  installationId: string,
  principalId: string,
  required: boolean,
): Promise<void> {
  if (required) {
    await authority
      .authorize(principalId, "administer", { kind: "installation", id: installationId })
      .catch((error: unknown) => {
        throw QualifiedAuthorizationDeniedError.qualify(error, "gateway_managed_mode");
      });
  }
}

function requireNamespaceAcceptsAgents(namespace: Pick<Namespace, "status">): void {
  if (namespace.status !== "provisioning" && namespace.status !== "ready") {
    throw new ResourceStateConflictError("The Namespace does not accept new Agents.");
  }
}

function assertDistinctBindingEnvironments(
  sources: readonly AgentCredentialSourceBinding[],
  secretBindings: SecretBindings,
): void {
  const names = new Set<string>();
  for (const key of Object.keys(secretBindings)) {
    names.add(key);
    for (const normalized of normalizeOpenClawConfigEnvironmentKey(key)) {
      names.add(normalized);
    }
  }
  for (const { environment } of sources) {
    if (environment === undefined) {
      continue;
    }
    const expanded = [environment, ...normalizeOpenClawConfigEnvironmentKey(environment)];
    if (expanded.some((name) => names.has(name))) {
      throw new ResourceStateConflictError(
        "Credential bindings require distinct environment variables.",
      );
    }
    for (const name of expanded) {
      names.add(name);
    }
  }
}

function rejectDraftRepositorySources(sources: readonly CredentialSource[] | undefined) {
  if (sources?.some(({ type }) => type === "github-app-installation")) {
    throw new ResourceStateConflictError(
      "Choose a GitHub App Client and Repository grants. Deployment selects the Repository credential Source.",
    );
  }
}

export function createAgentDraftOperations(dependencies: AgentDraftDependencies) {
  async function validatePluginSelection(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    driver: PluginDriver | undefined,
    plugins: PluginDesiredState | undefined,
    harnessAuth: HarnessAuthBinding | null | undefined,
    resolveSource: (sourceId: string) => Promise<Readonly<CredentialSource> | undefined>,
    resolved: readonly CredentialSource[] = [],
    releases?: PluginReleaseMap,
  ) {
    const selected = selectedPluginBindings(driver, plugins);
    const plugin = await dependencies.credentialAccess.authorizePluginCredentialSources(
      state,
      principalId,
      namespaceId,
      selected,
      resolveSource,
      resolved,
    );
    await validatePluginCredentialSources(
      driver,
      plugins,
      plugin.sources,
      harnessAuth,
      plugin.templates,
      releases,
    );
    const staged = selected.filter(({ sourceId }) => plugin.templates.has(sourceId));
    if (staged.length > 0) {
      const descriptions = await describePluginBindings(
        driver,
        plugins,
        staged,
        plugin.sources,
        releases,
      );
      validatePluginRequestAuthority(descriptions, plugin.templates);
    }
    const stagedPluginIds = new Set(staged.map(({ pluginId }) => pluginId));
    for (const { pluginId, sourceId } of selected) {
      if (!plugin.templates.has(sourceId)) {
        stagedPluginIds.delete(pluginId);
      }
    }
    return {
      sourceIds: pluginSourceIds(staged),
      stagedPluginIds,
    };
  }

  async function readAgentConfiguration(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    configurationId: string,
  ): Promise<ConfigurationRecord> {
    await dependencies.authority.authorize(principalId, "read", {
      kind: "configuration",
      id: configurationId,
      namespaceId,
    });
    const configuration = await state.configurations.findConfiguration(
      namespaceId,
      configurationId,
    );
    if (!configuration || configuration.kind !== "agent") {
      throw new ScopeViolationError(
        "The Agent Configuration must belong to the exact Namespace and configure an Agent.",
      );
    }
    return configuration;
  }

  async function prepareBrowserConfiguration(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    agentId: string,
    configuration: ConfigurationRecord,
    preparation: AgentConfigurationPreparation,
  ): Promise<ConfigurationRecord> {
    await dependencies.authority.authorize(principalId, "update", {
      kind: "configuration",
      id: configuration.id,
      namespaceId: namespaceId,
    });
    if (configuration.generation !== preparation.expectedGeneration) {
      throw new ConfigurationGenerationConflictError();
    }
    // The Namespace lock serializes Agent creation and Configuration replacement. A
    // caller must not change another Agent's shared Configuration as a create side effect.
    const existingAgents = await state.agents.listAgents(namespaceId);
    if (existingAgents.some((agent) => agent.configurationId === configuration.id)) {
      throw new ResourceStateConflictError(
        "Browser access setup requires a Configuration that no Agent references.",
      );
    }
    const previous = await dependencies.savedConfigurationReader(configuration)();
    const prepared = await dependencies.updatePreparedConfiguration(principalId, {
      namespaceId: namespaceId,
      configurationId: configuration.id,
      expectedGeneration: preparation.expectedGeneration,
      values: preparation.prepare({ id: agentId, namespaceId: namespaceId }, previous.values),
    });
    return { ...configuration, generation: prepared.generation };
  }

  /**
   * A new Agent's managed mode defaults to whether the selected Compute Driver enforces it, so
   * an Agent on SSH Compute (or a Driver that does not declare support) is saved deployable
   * instead of failing at its first deploy (finding 2676). The default needs no Installation
   * administer: there is no enforcement to opt out of. Without a selected Compute it is on.
   */
  function gatewayManagedModeSupported(): boolean {
    const compute = dependencies.selectedCompute();
    return compute === undefined || compute.supportsGatewayManagedMode === true;
  }

  // Agent save refuses a managed mode the selected Compute Driver cannot apply, with deploy's
  // message, so it fails at save rather than at the next deploy (finding 2676).
  function requireGatewayManagedModeSupport(gatewayManagedMode: boolean): void {
    if (gatewayManagedMode && !gatewayManagedModeSupported()) {
      throw new ConfigurationHarnessError(GATEWAY_MANAGED_MODE_UNSUPPORTED);
    }
  }

  function authorizeGatewayManagedMode(principalId: string, required: boolean): Promise<void> {
    return authorizeGatewayManagedModeChange(
      dependencies.authority,
      dependencies.installationId,
      principalId,
      required,
    );
  }

  async function authorizeDraftModel(
    state: PlatformReadView | PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    auth: HarnessAuthBinding | PlannedModelAuth | null,
    providerId: string | undefined,
  ) {
    const source =
      auth?.method === "planned"
        ? undefined
        : await dependencies.harnessAuth.authorizeHarnessAuthSource(
            state,
            principalId,
            namespaceId,
            auth,
          );
    const selection = await dependencies.credentialAccess.selectedModelProvider(
      state,
      namespaceId,
      providerId,
      source,
      auth?.method === "planned" && auth.loginMode === "api_key",
    );
    return selection?.provider;
  }

  async function prepareCreateAgent(
    principalId: string,
    input: CreateAgentInput,
    resolveHarness?: HarnessResolver,
    configurationPreparation?: AgentConfigurationPreparation,
  ): Promise<() => Promise<Readonly<Agent>>> {
    if (!isName(input.name)) {
      throw new ScopeViolationError("The Agent name is invalid.");
    }
    if (!isNonEmptyString(input.configurationId)) {
      throw new ScopeViolationError("The exact Agent Configuration identity is missing.");
    }
    let initialWorkspaceFiles: InitialWorkspaceFiles | undefined;
    let workspaceDefaultsId: string | undefined;
    try {
      initialWorkspaceFiles = normalizeInitialWorkspaceFiles(input.initialWorkspaceFiles);
      workspaceDefaultsId = normalizeWorkspaceDefaultsId(input.workspaceDefaultsId);
    } catch {
      throw new ScopeViolationError("The initial workspace setup input is invalid.");
    }
    const harnessAuth = harnessAuthBinding(input.harnessAuth ?? null);
    const credentialSources = parseAgentCredentialSources(input.credentialSources);
    const networkProxy =
      input.networkProxy === undefined ? undefined : requestNetworkProxy(input.networkProxy);
    dependencies.platformDrivers(input.platformDrivers ?? []);
    const executionMode = input.executionMode ?? "embedded";
    if (!validExecutionMode(executionMode)) {
      throw new ScopeViolationError("The Agent Harness execution mode is invalid.");
    }
    const gatewayManagedMode = normalizeGatewayManagedMode(
      input.gatewayManagedMode,
      gatewayManagedModeSupported(),
    );
    const plugins = normalizeAgentPlugins(input.plugins);
    const pluginApprovers = normalizeAgentPluginApprovers(input.pluginApprovers);
    namespaceIdentity(input.namespaceId);
    const review = await dependencies.repositoryPolicy.reviewRepositoryDraft(
      principalId,
      input.namespaceId,
      undefined,
      input.repositoryAccess,
    );
    const save = async (state: PlatformUnitOfWork) => {
      await dependencies.authority.holdAuthority(state);
      const target: ResourceRef = {
        kind: "agent",
        id: input.namespaceId,
        namespaceId: input.namespaceId,
      };
      await dependencies.authority.authorize(principalId, "create", target);
      await authorizeGatewayManagedMode(principalId, input.gatewayManagedMode === false);
      requireGatewayManagedModeSupport(gatewayManagedMode);
      const namespace = await lockNamespace(state, input.namespaceId);
      if (review?.current) {
        await dependencies.repositoryPolicy.lockLiveReview(
          state,
          namespace.id,
          review.access,
          review.current,
        );
      }
      // AccessBinding deletes hold this lock: authorize again so a revocation that committed
      // while this write waited stops it before it leaves a durable Owner binding or grant.
      await dependencies.authority.authorize(principalId, "create", target);
      const backendId = dependencies.backendId(input.backendId);
      // Checked after authorization: the conflict names the Namespace state.
      requireNamespaceAcceptsAgents(namespace);
      const existingConfiguration = await readAgentConfiguration(
        state,
        principalId,
        namespace.id,
        input.configurationId,
      );
      await dependencies.guardProvisioningConfiguration(
        state,
        namespace.id,
        existingConfiguration.id,
      );
      const modelProvider = await authorizeDraftModel(
        state,
        principalId,
        namespace.id,
        harnessAuth,
        input.modelProviderId,
      );
      const { sources } = await dependencies.credentialAccess.authorizeAgentCredentialSources(
        state,
        principalId,
        namespace.id,
        credentialSources ?? [],
        harnessAuth,
      );
      rejectDraftRepositorySources(sources);
      const agentId = dependencies.nextAgentId();
      const configurationBindings = storedSecretBindings(existingConfiguration.secretBindings);
      assertDistinctBindingEnvironments(credentialSources ?? [], configurationBindings);
      await dependencies.authorizeBindings(state, principalId, namespace.id, configurationBindings);
      await dependencies.authorizeNetworkProxySource(
        principalId,
        namespace.id,
        networkProxy,
        (id) => state.credentialSources.lockCredentialSource(namespace.id, id),
      );
      const configuration =
        configurationPreparation === undefined
          ? existingConfiguration
          : await prepareBrowserConfiguration(
              state,
              principalId,
              namespace.id,
              agentId,
              existingConfiguration,
              configurationPreparation,
            );
      const savedConfiguration = dependencies.savedConfigurationReader(configuration);
      if (networkProxy !== undefined) {
        await admitNetworkProxy(
          dependencies.selectedCompute(),
          networkProxy,
          executionMode,
          (await savedConfiguration()).values,
        );
      }
      const { driver, releases } = await dependencies.validateAgentPlugins(
        state,
        namespace.id,
        principalId,
        plugins,
        pluginApprovers,
        async () => (await savedConfiguration()).values,
      );
      const { sourceIds, stagedPluginIds } = await validatePluginSelection(
        state,
        principalId,
        namespace.id,
        driver,
        plugins,
        harnessAuth,
        (sourceId) => state.credentialSources.lockCredentialSource(namespace.id, sourceId),
        sources,
        releases,
      );
      const repositoryAccess = dependencies.repositoryPolicy.repositorySettings(
        namespace.id,
        input.repositoryAccess,
        "request",
        review,
      );
      await dependencies.repositoryPolicy.validateRepositoryClientSelection(
        state,
        principalId,
        {
          namespaceId: namespace.id,
          ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
        },
        undefined,
        review,
      );
      await dependencies.validateSavedAgentTopology(
        resolveHarness,
        {
          executionMode,
          harnessAuth,
          modelProvider,
          repositoryAccess,
          workspaceSetup: initialWorkspaceFiles !== undefined,
          plugins,
          pluginDriver: driver,
          stagedPluginIds,
        },
        savedConfiguration,
      );

      const assignmentAccess = versionRepositoryAssignment(repositoryAccess);
      const agent = await state.agents.createAgent({
        id: agentId,
        namespaceId: namespace.id,
        name: input.name,
        configurationId: configuration.id,
        ...(modelProvider === undefined ? {} : { modelProviderId: modelProvider.id }),
        backendId,
        harnessAuth,
        ...(credentialSources === undefined || credentialSources.length === 0
          ? {}
          : { credentialSources }),
        executionMode,
        gatewayManagedMode,
        platformDrivers: input.platformDrivers ?? [],
        ...(networkProxy === undefined ? {} : { networkProxy }),
        ...(plugins === undefined ? {} : { plugins }),
        ...(driver && plugins && Object.keys(plugins).length
          ? { pluginDriver: pluginOwner(driver) }
          : {}),
        ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
        ...(assignmentAccess === undefined ? {} : { repositoryAccess: assignmentAccess }),
        servicePrincipalId: `service-agent-${agentId}`,
        desiredRuntimeState: "stopped",
        status: "active",
        createdAt: dependencies.timestamp(),
      });
      await dependencies.credentialAccess.grantSelectedPluginSources(
        state,
        principalId,
        agent,
        sourceIds,
      );
      await dependencies.bindCreator(state, principalId, {
        kind: "agent",
        id: agent.id,
        namespaceId: namespace.id,
      });
      if (initialWorkspaceFiles !== undefined) {
        await state.workspaceSetups.create({
          id: crypto.randomUUID(),
          namespaceId: namespace.id,
          agentId,
          ...(workspaceDefaultsId === undefined ? {} : { defaultsId: workspaceDefaultsId }),
          files: initialWorkspaceFiles,
          completed: false,
        });
      }
      return agent;
    };
    return () => dependencies.transactions.transact(save);
  }

  async function validateAgentCreate(
    principalId: string,
    input: ValidateAgentCreateInput,
    resolveHarness?: HarnessResolver,
  ): Promise<void> {
    if (input.name !== undefined && !isName(input.name)) {
      throw new ScopeViolationError("The Agent name is invalid.");
    }
    let initialWorkspaceFiles: InitialWorkspaceFiles | undefined;
    try {
      initialWorkspaceFiles = normalizeInitialWorkspaceFiles(input.initialWorkspaceFiles);
    } catch {
      throw new ScopeViolationError("The initial workspace setup input is invalid.");
    }
    dependencies.platformDrivers(input.platformDrivers ?? []);
    const executionMode = input.executionMode ?? "embedded";
    if (!validExecutionMode(executionMode)) {
      throw new ScopeViolationError("The Agent Harness execution mode is invalid.");
    }
    const plugins = normalizeAgentPlugins(input.plugins);
    const pluginApprovers = normalizeAgentPluginApprovers(input.pluginApprovers);
    const proposed = input.harnessAuth;
    const harnessAuth =
      proposed &&
      Object.keys(proposed).length === 1 &&
      (proposed.method === "api_key" || proposed.method === "codex_pat")
        ? { method: "planned" as const, loginMode: proposed.method }
        : harnessAuthBinding(proposed ?? null);
    const networkProxy =
      input.networkProxy === undefined ? undefined : requestNetworkProxy(input.networkProxy);
    namespaceIdentity(input.namespaceId);
    await dependencies.authority.authorize(principalId, "create", {
      kind: "agent",
      id: input.namespaceId,
      namespaceId: input.namespaceId,
    });
    await authorizeGatewayManagedMode(
      principalId,
      normalizeGatewayManagedMode(input.gatewayManagedMode, true) === false,
    );
    requireGatewayManagedModeSupport(
      normalizeGatewayManagedMode(input.gatewayManagedMode, gatewayManagedModeSupported()),
    );
    await dependencies.transactions.read(async (state) => {
      const namespace = await exactNamespace(state, input.namespaceId);
      requireNamespaceAcceptsAgents(namespace);
      if (input.configuration?.kind !== "agent") {
        throw new ScopeViolationError("The Configuration kind must identify an Agent.");
      }
      const values = freezeConfigurationValues(input.configuration.values);
      await admitNetworkProxy(dependencies.selectedCompute(), networkProxy, executionMode, values);
      await dependencies.authorizeNetworkProxySource(
        principalId,
        namespace.id,
        networkProxy,
        (id) => state.credentialSources.findCredentialSource(namespace.id, id),
      );
      const secretBindings =
        input.configuration.secretBindings === undefined
          ? undefined
          : normalizeRequestSecretBindings(
              input.configuration.secretBindings,
              "/configuration/secretBindings",
            );
      // The form saves the Configuration first, so its content rules answer first, in
      // createConfiguration's order.
      rejectCrossNamespaceSecretSources(namespace.id, secretBindings);
      const configurationDriver = dependencies.configurationDriver();
      // Use one unsaved Configuration for Driver admission and Agent topology checks.
      const configuration: Configuration = Object.freeze({
        id: "cfg_00000000-0000-4000-8000-000000000000",
        namespaceId: namespace.id,
        kind: "agent",
        generation: 1,
        values,
        createdAt: dependencies.timestamp(),
      });
      await configurationDriver.validateSize?.(values);
      dependencies.validateConfigurationContent(values, secretBindings);
      await configurationDriver.validate(configuration);
      const modelProvider = await authorizeDraftModel(
        state,
        principalId,
        namespace.id,
        harnessAuth,
        input.modelProviderId,
      );
      const { driver, releases } = await dependencies.validateAgentPlugins(
        state,
        namespace.id,
        principalId,
        plugins,
        pluginApprovers,
        () => values,
      );
      const { stagedPluginIds } = await validatePluginSelection(
        state,
        principalId,
        namespace.id,
        driver,
        plugins,
        harnessAuth?.method === "credential_source" ? harnessAuth : null,
        (sourceId) => state.credentialSources.findCredentialSource(namespace.id, sourceId),
        [],
        releases,
      );
      await dependencies.validateSavedAgentTopology(
        resolveHarness,
        {
          executionMode,
          harnessAuth,
          modelProvider,
          development: input.development,
          repositoryAccess: undefined,
          workspaceSetup: initialWorkspaceFiles !== undefined,
          plugins,
          pluginDriver: driver,
          stagedPluginIds,
        },
        async () => configuration,
      );
      // After `agent:create` in this Namespace, as create's 409 reveals the name (errors.ts).
      if (input.name !== undefined) {
        await refuseTakenAgentName(state, namespace.id, input.name);
      }
    });
  }

  async function prepareUpdateAgent(
    principalId: string,
    input: UpdateAgentInput,
    resolveHarness?: HarnessResolver,
  ): Promise<() => Promise<Readonly<Agent>>> {
    if (!isNonEmptyString(input.agentId)) {
      throw new ScopeViolationError("The exact Agent identity is missing.");
    }
    if (input.configurationId !== undefined && !isNonEmptyString(input.configurationId)) {
      throw new ScopeViolationError("The exact Agent Configuration identity is missing.");
    }
    if (
      input.configurationId === undefined &&
      input.gatewayManagedMode === undefined &&
      input.platformDrivers === undefined &&
      input.networkProxy === undefined &&
      input.modelProviderId === undefined
    ) {
      throw new ScopeViolationError(
        "An Agent update must name a Configuration, Model Provider, Gateway managed mode, Network proxy, or Platform Drivers.",
      );
    }
    if (input.platformDrivers !== undefined) {
      dependencies.platformDrivers(input.platformDrivers);
    }
    const requestedAuth =
      input.harnessAuth === undefined ? undefined : harnessAuthBinding(input.harnessAuth);
    const requestedSources = parseAgentCredentialSources(input.credentialSources);
    const requestedProxy =
      input.networkProxy == null ? input.networkProxy : requestNetworkProxy(input.networkProxy);
    if (input.executionMode !== undefined && !validExecutionMode(input.executionMode)) {
      throw new ScopeViolationError("The Agent Harness execution mode is invalid.");
    }
    const gatewayManagedMode =
      input.gatewayManagedMode === undefined
        ? undefined
        : normalizeGatewayManagedMode(input.gatewayManagedMode);
    const plugins = normalizeAgentPlugins(input.plugins);
    const pluginApprovers =
      input.pluginApprovers === null ? null : normalizeAgentPluginApprovers(input.pluginApprovers);
    namespaceIdentity(input.namespaceId);
    const review = await dependencies.repositoryPolicy.reviewRepositoryDraft(
      principalId,
      input.namespaceId,
      input.agentId,
      input.repositoryAccess,
    );
    const save = async (state: PlatformUnitOfWork) => {
      // Discovery can outlive the session. Hold authority before taking the
      // Namespace lock, including when this edit clears the assigned account.
      if (
        input.repositoryStandingApproval !== undefined ||
        (input.repositoryAccess !== undefined &&
          dependencies.repositoryPolicy.usesLiveGitHubPolicy())
      ) {
        await dependencies.authority.holdAuthority(state);
      }
      const target = {
        kind: "agent",
        id: input.agentId,
        namespaceId: input.namespaceId,
      } as const;
      await dependencies.authority.authorize(principalId, "update", target);
      const namespace = await lockNamespace(state, input.namespaceId);
      if (review?.current) {
        await dependencies.repositoryPolicy.lockLiveReview(
          state,
          namespace.id,
          review.access,
          review.current,
        );
      }
      // Namespace IAM writes share this lock. Use the policy after any writer ahead of us.
      await dependencies.authority.authorize(principalId, "update", target);
      const agent = await state.agents.lockAgent(namespace.id, input.agentId);
      if (!agent) {
        throw new ScopeViolationError(
          "The Agent does not belong to the exact Installation and Namespace.",
        );
      }
      if (agent.status !== "active") {
        throw new AgentDeletingError();
      }
      const configurationId = input.configurationId ?? agent.configurationId;
      if (gatewayManagedMode !== undefined) {
        await authorizeGatewayManagedMode(
          principalId,
          gatewayManagedMode !== agent.gatewayManagedMode,
        );
        requireGatewayManagedModeSupport(gatewayManagedMode);
      }
      const configuration = await readAgentConfiguration(
        state,
        principalId,
        namespace.id,
        configurationId,
      );
      await dependencies.guardAgentProvisioning(state, namespace.id, agent.id);
      await dependencies.guardProvisioningConfiguration(state, namespace.id, configurationId);
      const previousAuth = harnessAuthBinding(agent.harnessAuth);
      if (agent.networkProxy?.credentialSourceId !== undefined) {
        await dependencies.authority.authorize(principalId, "operate", {
          kind: "credential_source",
          namespaceId: namespace.id,
          id: agent.networkProxy.credentialSourceId,
        });
      }
      if (requestedProxy != null) {
        await dependencies.authorizeNetworkProxySource(
          principalId,
          namespace.id,
          requestedProxy,
          (id) => state.credentialSources.lockCredentialSource(namespace.id, id),
        );
      }
      // Every update needs the caller's grant on each source the Agent binds now, but not a
      // usable record: after a Secret Driver or Credential Gateway change, an update must still
      // be able to replace or drop what the new driver does not own. Only what the update
      // binds is looked up, and deploy admission rechecks every bound source.
      // A denial here says it is for the current Harness authentication, which an update that
      // replaces it also needs (finding D763).
      await dependencies.harnessAuth
        .authorizeBoundHarnessAuth(principalId, namespace.id, previousAuth)
        .catch((error: unknown) => {
          throw QualifiedAuthorizationDeniedError.qualify(error, "current_harness_auth");
        });
      await dependencies.credentialAccess.authorizeBoundCredentialSources(
        principalId,
        namespace.id,
        agent.credentialSources ?? [],
      );
      const auth = requestedAuth === undefined ? previousAuth : requestedAuth;
      const providerId =
        input.modelProviderId === undefined
          ? agent.modelProviderId
          : (input.modelProviderId ?? undefined);
      // Retaining a binding is not a new selection. Deployment always checks the
      // selected Source's current Template, even if the draft has not changed.
      let modelProvider;
      if (requestedAuth !== undefined || input.modelProviderId !== undefined) {
        modelProvider = await authorizeDraftModel(
          state,
          principalId,
          namespace.id,
          auth,
          providerId,
        );
      } else if (providerId) {
        modelProvider = await state.modelProviders.findModelProvider(providerId);
      }
      const unpublished = modelProvider?.connectionTemplateIds.length === 0;
      let sources =
        requestedSources === undefined
          ? undefined
          : (
              await dependencies.credentialAccess.authorizeAgentCredentialSources(
                state,
                principalId,
                namespace.id,
                requestedSources,
                auth,
              )
            ).sources;
      rejectDraftRepositorySources(sources);
      if (requestedSources === undefined && requestedAuth !== undefined) {
        const retained = agent.credentialSources ?? [];
        assertHarnessSourceListed(retained, requestedAuth);
        if (
          requestedAuth?.method === "credential_source" &&
          retained.find(({ sourceId }) => sourceId === requestedAuth.sourceId)?.environment !==
            undefined
        ) {
          throw new AgentCredentialSourceBindingError(
            "The Harness authentication credential source cannot specify a custom environment variable.",
          );
        }
        // Admission permits a managed TokenService source only as the Harness source, so
        // changing authentication can leave only the previous selection attached incorrectly.
        if (
          previousAuth?.method === "credential_source" &&
          (requestedAuth?.method !== "credential_source" ||
            requestedAuth.sourceId !== previousAuth.sourceId) &&
          retained.some(({ sourceId }) => sourceId === previousAuth.sourceId)
        ) {
          // Owner metadata is immutable and the Namespace fence excludes deletion. A
          // nonlocking read avoids taking a source lock after a newly selected Secret.
          const source = await state.credentialSources.findCredentialSource(
            namespace.id,
            previousAuth.sourceId,
          );
          if (source !== undefined) {
            throw new ResourceStateConflictError(
              "This TokenService source must remain the selected Harness authentication source.",
            );
          }
        }
      }
      // Saving the Agent rechecks every Source in its current Configuration.
      const secretBindings = storedSecretBindings(configuration.secretBindings);
      // Deployment checks every variable again, so an update that changes neither the Sources
      // nor the Configuration is not refused for a Secret binding added to it since.
      if (requestedSources !== undefined || configurationId !== agent.configurationId) {
        assertDistinctBindingEnvironments(
          requestedSources ?? agent.credentialSources ?? [],
          secretBindings,
        );
      }
      await dependencies.authorizeBindings(state, principalId, namespace.id, secretBindings);
      const savedConfiguration = dependencies.savedConfigurationReader(configuration);
      const selectedProxy = requestedProxy === undefined ? agent.networkProxy : requestedProxy;
      if (selectedProxy != null) {
        await admitNetworkProxy(
          dependencies.selectedCompute(),
          selectedProxy,
          input.executionMode ?? agent.executionMode,
          (await savedConfiguration()).values,
        );
      }
      const selections = plugins ?? agent.plugins;
      const { driver, releases } = await dependencies.validateAgentPlugins(
        state,
        namespace.id,
        principalId,
        selections,
        pluginApprovers === null ? undefined : (pluginApprovers ?? agent.pluginApprovers),
        async () => (await savedConfiguration()).values,
        agent,
        plugins === undefined ? "stored" : "request",
      );
      let selectedSourceIds: readonly string[] = [];
      let stagedPluginIds: ReadonlySet<string>;
      if (
        plugins !== undefined &&
        agent.plugins &&
        Object.values(agent.plugins).some((selection) => selection.driverPolicy !== undefined)
      ) {
        const previousDriver = dependencies
          .pluginDrivers()
          .find(
            ({ id, implementation }) =>
              id === agent.pluginDriver?.id && implementation === agent.pluginDriver.implementation,
          );
        if (!previousDriver) {
          throw new ConfigurationHarnessError("The Agent's saved Plugin Driver is unavailable.");
        }
        const previous = selectedPluginBindings(previousDriver, agent.plugins);
        await dependencies.credentialAccess.authorizeBoundCredentialSources(
          principalId,
          namespace.id,
          pluginSourceIds(previous).map((sourceId) => ({ sourceId })),
        );
      }
      if (plugins !== undefined || sources !== undefined) {
        if (sources === undefined) {
          sources = (
            await dependencies.credentialAccess.authorizeAgentCredentialSources(
              state,
              principalId,
              namespace.id,
              agent.credentialSources ?? [],
              auth,
            )
          ).sources;
        }
        const selected = await validatePluginSelection(
          state,
          principalId,
          namespace.id,
          driver,
          selections,
          auth,
          (sourceId) => state.credentialSources.lockCredentialSource(namespace.id, sourceId),
          sources,
          releases,
        );
        selectedSourceIds = selected.sourceIds;
        stagedPluginIds = selected.stagedPluginIds;
      } else {
        stagedPluginIds = await dependencies.credentialAccess.savedStagedPluginIds(
          state,
          agent,
          selectedPluginBindings(driver, agent.plugins),
        );
      }
      const backendId = dependencies.backendId(input.backendId, agent.backendId);
      const repositoryAccess = dependencies.repositoryPolicy.repositorySettings(
        namespace.id,
        input.repositoryAccess,
        "request",
        review,
      );
      await dependencies.repositoryPolicy.validateRepositoryClientSelection(
        state,
        principalId,
        {
          namespaceId: namespace.id,
          ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
        },
        agent.repositoryAccess,
        review,
        input.expectedRepositoryAssignmentVersion,
      );
      // The pair as it will be stored. A pending workspace setup is delivered by the first
      // deployment, so it is checked against the Configuration this update names. A completed
      // setup is delivered by every deployment, so it is checked when the update names another
      // Configuration or execution mode (finding 2296). An update that keeps both is not
      // checked, so an Agent broken by a later Configuration edit stays editable; deployment
      // refuses that pair.
      const workspaceSetup = await state.workspaceSetups.find(namespace.id, agent.id);
      const topologyChanged =
        configurationId !== agent.configurationId ||
        (input.executionMode !== undefined && input.executionMode !== agent.executionMode);
      await dependencies.validateSavedAgentTopology(
        resolveHarness,
        {
          executionMode: input.executionMode ?? agent.executionMode,
          harnessAuth: auth,
          modelProvider: unpublished ? undefined : modelProvider,
          repositoryAccess: repositoryAccess ?? agent.repositoryAccess,
          workspaceSetup:
            workspaceSetup !== undefined && (!workspaceSetup.completed || topologyChanged),
          plugins: selections,
          pluginDriver: driver,
          stagedPluginIds,
        },
        savedConfiguration,
      );
      // The reverse of the policy save's check: a binding added beside a saved grant that
      // reaches the repository hosts (finding 2144).
      if ((repositoryAccess ?? agent.repositoryAccess)?.repositories.length) {
        await dependencies.refuseRepositoryNetworkOverlap(
          principalId,
          await state.sandboxPolicies.find(namespace.id, agent.id),
        );
      }
      const updated = await state.agents.updateConfiguration(
        namespace.id,
        agent.id,
        configurationId,
        input.executionMode,
        requestedAuth,
        input.backendId === undefined ? undefined : backendId,
        plugins,
        pluginApprovers,
        versionRepositoryAssignment(repositoryAccess, agent.repositoryAccess),
        requestedSources,
        gatewayManagedMode,
        plugins === undefined
          ? undefined
          : driver && Object.keys(plugins).length
            ? pluginOwner(driver, agent)
            : null,
        requestedProxy,
        input.modelProviderId,
        input.platformDrivers,
      );
      if (!updated) {
        throw new ResourceStateConflictError("The Agent Configuration changed during its update.");
      }
      if (plugins !== undefined) {
        await dependencies.credentialAccess.grantSelectedPluginSources(
          state,
          principalId,
          updated,
          selectedSourceIds,
        );
      }
      await dependencies.repositoryPolicy.reconcileAgentBindings(
        state,
        principalId,
        agent,
        updated,
        repositoryAccess !== undefined,
        input.repositoryStandingApproval,
      );
      return unpublished ? { ...updated, modelProviderUnpublished: true as const } : updated;
    };
    return () => dependencies.transactions.transact(save);
  }

  return { prepareCreateAgent, validateAgentCreate, prepareUpdateAgent };
}
