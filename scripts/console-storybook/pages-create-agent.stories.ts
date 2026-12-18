import { story } from "./story.ts";

export const CreateNetworkProxy = { ...story("createNetworkProxy"), name: "Gateway Channel Proxy" };

export default { title: "Pages/Create Agent" };

export const AddModelProviderOnCreate = story("addModelProviderOnCreate");
export const AddModelProviderTemplatesUnavailable = story("addModelProviderTemplatesUnavailable");
export const CreateSavedProvider = story("createSavedProvider");
export const CreateOAuthModelProvider = story("createOAuthModelProvider");
export const CreateOAuthModelProviderDenied = story("createOAuthModelProviderDenied");
export const CreatePresetOnlyProxy = story("createPresetOnlyProxy");
export const CreateModelDiscoveryLoading = story("createModelDiscoveryLoading");
export const CreateModelDiscoveryDenied = story("createModelDiscoveryDenied");
export const CreateModelDiscoveryEmpty = story("createModelDiscoveryEmpty");
export const CreateModelDiscoveryUnavailable = story("createModelDiscoveryUnavailable");
export const CreateMultipleModels = story("createMultipleModels");
export const CreateBuiltInModels = story("createBuiltInModels");
export const CreateSavedProviderMissingKey = story("createSavedProviderMissingKey");
export const CreateSavedProvidersLoading = story("createSavedProvidersLoading");
export const CreateSavedProvidersUnavailable = story("createSavedProvidersUnavailable");
export const CreateSavedProviderEnrollmentDenied = story("createSavedProviderEnrollmentDenied");

export const CreateStart = { ...story("createStart"), name: "New form" };
export const NamespaceProvisioning = {
  ...story("createNamespaceProvisioning"),
  name: "Namespace still provisioning",
};
export const FormNamespaceProvisioning = story("createFormNamespaceProvisioning");
export const FormNamespaceBecomesReady = story("createFormNamespaceBecomesReady");
export const FormDirectCredentialDraft = story("createFormDirectCredentialDraft");
export const FormNamespaceFailed = story("createFormNamespaceFailed");
export const FormNamespaceMissing = story("createFormNamespaceMissing");
export const CreateForm = { ...story("createForm"), name: "OpenAI with Codex harness" };
export const CreateNativeAdmin = story("createNativeAdmin");
export const CreateMemberBrowserChat = story("createMemberBrowserChat");
export const CreateNativeAdminSelected = story("createNativeAdminSelected");
export const CreateNativeAdminDisabled = story("createNativeAdminDisabled");
export const CreateAgentSaveRefused = story("createAgentSaveRefused");
export const CreateAgentSaveConfigurationReadRefused = story(
  "createAgentSaveConfigurationReadRefused",
);
export const CreateRepositoryOnlyCredentialProxy = story("createRepositoryOnlyCredentialProxy");
export const CreateRepositoryNotConfigured = {
  ...story("createRepositoryNotConfigured"),
  name: "Repository access not set up",
};
export const CreateInvalidConfiguration = {
  ...story("createInvalidConfiguration"),
  name: "Invalid Configuration JSON",
};
export const CreateConfigurationSettings = story("createConfigurationSettings");
export const CreateConfigurationSettingsMobile = {
  ...story("createConfigurationSettings", { frameWidth: "390px" }),
  name: "Configuration in the Settings view at 390px",
};
export const CreateInvalidPluginSelections = {
  ...story("createInvalidPluginSelections", { frameHeight: "480px" }),
  name: "Invalid Plugin selections JSON",
};
export const PluginsUnavailable = {
  ...story("createPluginsUnavailable"),
  name: "Imported skills with an API key",
};
export const CodexMixed = {
  ...story("createCodexMixed"),
  name: "Skills and remote MCP with an API key",
};
export const CodexMcp = {
  ...story("createCodexMcp"),
  name: "Remote MCP with an API key",
};
export const CodexPublicMcp = {
  ...story("createCodexPublicMcp"),
  name: "Public MCP without server credentials",
};
export const CodexPublicMcpRejected = {
  ...story("createCodexPublicMcpRejected"),
  name: "Public MCP requires an account",
};
export const OpenClawPublicMcp = {
  ...story("createOpenClawPublicMcp"),
  name: "OpenClaw public MCP with tool approval",
};
export const PluginsConfigured = {
  ...story("createPluginsConfigured"),
  name: "Edit existing plugin policies",
};
export const PluginAccountConsent = story("createPluginAccountConsent");
export const PluginsDiscovered = story("createPluginsDiscovered");
export const PluginsShortWindow = {
  ...story("createPluginsDiscovered", {
    name: "Short window plugin picker",
    frameWidth: "1440px",
    frameHeight: "480px",
    instructions:
      "Scroll the catalog browser with setup collapsed and expanded, choose Calendar, and reach pagination.",
  }),
  name: "Short window plugin picker",
};
export const PluginsPrefetch = story("createPluginsPrefetch");
export const PluginsSearchLoading = story("createPluginsSearchLoading");
export const PluginsToolsLoading = story("createPluginsToolsLoading");
export const PluginsRequirePatSource = story("createPluginsRequirePatSource");
export const PatSourceEnrollmentDenied = story("createPatSourceEnrollmentDenied");
export const PluginsTools = story("createPluginsTools");
export const PluginsPolicies = story("createPluginsPolicies");
export const PluginApproversMissingSource = story("createPluginApproversMissingSource");
export const PluginApproversLookup = story("createPluginApproversLookup");
export const PluginsSetupReminder = story("createPluginsSetupReminder");
export const PluginsSecondPage = story("createPluginsSecondPage");
export const PluginsEmpty = story("createPluginsEmpty");
export const PluginsLoading = story("createPluginsLoading");
export const PluginsRefreshDenied = story("createPluginsRefreshDenied");
export const PluginsRejected = story("createPluginsRejected");
export const PluginsError = story("createPluginsError");
export const PluginsDetailsError = story("createPluginsDetailsError");
export const CreateSlackSourceMenu = {
  ...story("createSlackSourceMenu"),
  name: "Create a Slack credential before the Agent exists",
};
export const CreateSlackSourceRefused = {
  ...story("createSlackSourceRefused"),
  name: "Slack credential creation refused",
};
export const CreateSlackSourceUnconfirmed = {
  ...story("createSlackSourceUnconfirmed"),
  name: "Slack credential creation unconfirmed",
};
export const CreateAgentNameRefused = story("createAgentNameRefused");
export const CreateWorkspaceFileRefused = story("createWorkspaceFileRefused");
export const CreateSlackNativeSigningSource = story("createSlackNativeSigningSource");
export const CreateSlackSourceStaged = story("createSlackSourceStaged");
export const CreateSlackChannelAccessRequired = {
  ...story("createSlackChannelAccessRequired"),
  name: "Slack channel sender required",
};
export const CreateSlackAllowEveryone = {
  ...story("createSlackAllowEveryone"),
  name: "Slack allow everyone",
};
export const CreateProvisioningSources = {
  ...story("createProvisioningSources"),
  name: "Provisioning with saved Sources",
};
export const CreateDeploymentPending = story("createDeploymentPending");
export const CreatePending = story("createPending");
export const CreateDeploymentNamedWait = story("createDeploymentNamedWait");
export const CreateDeploymentPodQuotaFull = story("createDeploymentPodQuotaFull");
export const CreateDeploymentImagePullFailed = story("createDeploymentImagePullFailed");
export const CreateDeploymentSuperseded = {
  ...story("createDeploymentSuperseded"),
  name: "A newer deployment took over",
};
export const CreateDeploymentFailed = story("createDeploymentFailed");
export const CreateMalformedProvisioningRevision = story("createMalformedProvisioningRevision");
export const CreateMalformedProvisioningMessage = story("createMalformedProvisioningMessage");
export const CreateDeploymentStopped = story("createDeploymentStopped");
export const CreateProvisioningStopped = story("createProvisioningStopped");
export const CreateUnsupportedProvisioning = {
  ...story("createUnsupportedProvisioning"),
  name: "Unsupported provisioning",
};
export const CreatePresetWorkspaceFiles = {
  ...story("createPresetWorkspaceFiles"),
  name: "Preset workspace files",
};
export const CreateWorkspaceFiles = { ...story("createWorkspaceFiles"), name: "Workspace files" };
export const CreatePresetMultiline = story("createPresetMultiline");
export const CreatePresetMultilineApplied = story("createPresetMultilineApplied");
export const ExistingCredentialSourceLoading = story("createExistingSourceLoading");
export const ExistingCredentialSourceListFailure = story("createExistingSourceListFailure");
export const DedicatedModelDeliveryUnavailable = story("createModelDeliveryUnavailable");
export const ExistingCredentialSourceNoMatch = story("createExistingSourceNoMatch");
export const CreateExistingCredentialSourceDenied = story("createExistingSourceDenied");
export const CreateWithExistingCredentialSource = {
  ...story("createWithExistingCredentialSource"),
  name: "Reuse an existing Credential Source",
};
export const DirectTemplateExcluded = story("createDirectTemplateExcluded");
export const InterceptorPlainCredentialSource = story("createInterceptorPlainCredentialSource");
export const ExistingSourceDestinationMismatch = story(
  "createExistingSourceUnsupportedDestination",
);
export const CreateModelCredentialDialog = story("createModelCredentialDialog");
export const CreateDedicatedOpenclaw = story("createDedicatedOpenclaw");
export const GatewayBindingEmbedded = story("createGatewayBindingEmbedded");
export const CreateDedicatedCodexCredentialSource = story("createDedicatedCodexCredentialSource");
export const GatewayConfigurationCredentialBinding = story(
  "createGatewayConfigurationCredentialBinding",
);
export const CreateCredentialRegistrationRefused = story("createCredentialRegistrationRefused");
export const CreateCredentialSourceDenied = story("createCredentialSourceDenied");
export const CreateCredentialSourcePending = story("createCredentialSourcePending");
export const CreateEmbedded = { ...story("createEmbedded"), name: "Embedded OpenClaw" };
export const CreateEmbeddedCredentialSource = {
  ...story("createEmbeddedCredentialSource"),
  name: "Embedded OpenClaw with a Credential Source",
};
export const CreateOpenclawWithoutNativeWorkers = {
  ...story("createOpenclawWithoutNativeWorkers"),
  name: "OpenClaw without native worker support",
};
export const CreateOpenclawNoExecutionMode = {
  ...story("createOpenclawNoExecutionMode"),
  name: "OpenClaw with no usable execution mode",
};
export const CreateOpenclawSettingRefusal = {
  ...story("createOpenclawSettingRefusal"),
  name: "OpenClaw refused by Sandbox Driver settings",
};
export const CreateOpenclawSettingRefusalAnthropic = {
  ...story("createOpenclawSettingRefusalAnthropic"),
  name: "OpenClaw refused by Sandbox Driver settings, Anthropic",
};
export const CreateOpenclawSandboxDriverOutage = {
  ...story("createOpenclawSandboxDriverOutage"),
  name: "OpenClaw during a Sandbox Driver outage",
};
export const CreateOpenclawSandboxDedicated = {
  ...story("createOpenclawSandboxDedicated"),
  name: "OpenClaw on a Sandbox Driver installation",
};
export const CreateDedicatedOpenclawExperimental = {
  ...story("createDedicatedOpenclawExperimental"),
  name: "Experimental Dedicated OpenClaw",
};
export const RepositorySelection = {
  ...story("createRepositoriesSelected"),
  name: "Repositories using the Agent default",
};
export const RepositoryDetails = story("createRepositoriesDetails");
export const RepositoryDescriptionsPending = story("createRepositoriesDescriptionsPending");
export const RepositoryHiddenCharacters = story("createRepositoriesHiddenCharacters");
export const RepositoryLocaleSearch = story("createRepositoriesLocaleSearch");
export const RepositoryNoMatches = story("createRepositoriesNoMatches");
export const AssignedGitHubRepositories = story("createAssignedGitHub");
export const AssignedGitHubReadOnly = story("createAssignedGitHubReadOnly");
export const AssignedGitHubRefresh = story("createAssignedGitHubRefresh");
export const AssignedGitHubRecovery = {
  ...story("createAssignedGitHubRecovery"),
  name: "Retry after removing the last GitHub repository",
};
export const GitHubRepositoryGrants = {
  ...story("createGitHubRepositoryGrants"),
  name: "GitHub repository access",
};
export const GitHubClient = {
  ...story("createGitHubClient"),
  name: "GitHub repository access with a registered App",
};
export const GitHubClientNoClients = {
  ...story("createGitHubClientNoClients"),
  name: "GitHub repository access without a registered App",
};
export const GitHubClientLoading = {
  ...story("createGitHubClientLoading"),
  name: "GitHub App Clients loading",
};
export const GitHubClientError = {
  ...story("createGitHubClientError"),
  name: "GitHub App Client discovery failed",
};
export const GitHubClientMember = {
  ...story("createGitHubClientMember"),
  name: "GitHub repository Client selection for a member",
};
export const RepositoryContributor = {
  ...story("createRepositoriesContributor"),
  name: "Contributor without issue management",
};
export const RepositoryCollaborator = {
  ...story("createRepositoriesCollaborator"),
  name: "Contributor with issue management",
};
export const RepositoryEmpty = {
  ...story("createRepositoriesEmpty"),
  name: "No approved repositories",
};
export const RepositoryLoading = {
  ...story("createRepositoriesLoading"),
  name: "Repository discovery pending",
};
export const RepositoryUnavailable = {
  ...story("createRepositoriesUnavailable"),
  name: "Repository choices unavailable",
};
export const RepositoryDenied = {
  ...story("createRepositoriesDenied"),
  name: "Repository discovery denied",
};
export const RepositoryAmbiguous = {
  ...story("createRepositoriesAmbiguous"),
  name: "Repository authorization unverified",
};
export const RepositoryRecovery = {
  ...story("createRepositoriesRecovery"),
  name: "Reselect repositories after rejection",
};
export const CreatePreset = { ...story("createPreset"), name: "Preset variables" };
export const CreateBoundCredentialPreset = {
  ...story("createBoundCredentialPreset"),
  name: "Preset with saved model credential",
};
export const PresetPluginAccountDraft = story("createPresetPluginAccountDraft");
export const CreateEmbeddedBoundCredentialPreset = {
  ...story("createEmbeddedBoundCredentialPreset"),
  name: "Embedded Preset with a saved Credential Source",
};
export const CreateWithPresetCredentialSource = {
  ...story("createWithPresetCredentialSource"),
  name: "Preset with a model Credential Source",
};
export const CreatePresetInvalidField = {
  ...story("createPresetInvalidField"),
  name: "Preset with an invalid field",
};
export const CreatePresetNonTextPrimary = {
  ...story("createPresetNonTextPrimary"),
  name: "Preset with a non-text primary",
};
export const CreateCapabilitiesDenied = {
  ...story("createCapabilitiesDenied"),
  name: "Permission check failed",
};
export const CreatePermissionRetryDenied = {
  ...story("createPermissionRetryDenied"),
  name: "Permission retry refuses Agent create",
};
export const CreateMember = {
  ...story("createMember"),
  name: "Member with Agent create",
};
export const CreateMemberProvisioning = {
  ...story("createMemberProvisioning"),
  name: "Member provisions a Dedicated Agent",
};
export const CreateMemberGrantRefused = {
  ...story("createMemberGrantRefused"),
  name: "Member Agent created, opens its draft",
};
export const CreateMemberCredentialSource = {
  ...story("createMemberCredentialSource"),
  name: "Member creates a Credential Source",
};
export const CreateRestricted = {
  ...story("createRestricted"),
  name: "Create Agent unavailable for this caller",
};
export const CreateCapabilitiesError = {
  ...story("createCapabilitiesError"),
  name: "Capability check failure",
};
export const CreateNoPresets = { ...story("createNoPresets"), name: "No Presets" };
export const CreateNoDefaultPreset = {
  ...story("createNoDefaultPreset"),
  name: "Other Presets, no default",
};
export const CreateAnthropic = {
  ...story("createAnthropic"),
  name: "Anthropic with OpenClaw harness",
};
export const CreateCodexPat = { ...story("createCodexPat"), name: "Service Accounts" };
export const CreateOAuth = story("createOAuth");
export const CreateWithSavedCodexOAuth = {
  ...story("createWithSavedCodexOAuth"),
  name: "Reuse a saved ChatGPT OAuth Source",
};
export const CreateOAuthPending = story("createOAuthPending");
export const CreateOAuthReady = story("createOAuthReady");
export const CreateOAuthDenied = story("createOAuthDenied");
export const CreateOAuthUnavailable = story("createOAuthUnavailable");
export const CreateOAuthNotOffered = story("createOAuthNotOffered");
export const CreateOAuthStartUnconfirmed = story("createOAuthStartUnconfirmed");
export const CreateOAuthError = story("createOAuthError");
export const CreateOAuthExpired = story("createOAuthExpired");
export const CreatePatToOpenClaw = {
  ...story("createPatToOpenClaw"),
  name: "Switch from Service Accounts to OpenClaw",
};
export const CreateBoundPatPreset = {
  ...story("createBoundPatPreset"),
  name: "Preset with saved service account token",
};
export const CreateModels = {
  ...story("createModels"),
  name: "Model choices before credential entry",
};
export const CreateCompatibleModels = {
  ...story("createCompatibleModels"),
  name: "OpenAI-compatible model list",
};
export const CreateCompatibleModelsLoading = {
  ...story("createCompatibleModelsLoading"),
  name: "OpenAI-compatible model list loading",
};
export const CreateCompatibleModelsMissingKey = {
  ...story("createCompatibleModelsMissingKey"),
  name: "OpenAI-compatible model list missing key",
};
export const CreateCompatibleModelsEmpty = {
  ...story("createCompatibleModelsEmpty"),
  name: "OpenAI-compatible model list empty",
};
export const CreateCompatibleModelsDenied = {
  ...story("createCompatibleModelsDenied"),
  name: "OpenAI-compatible model list denied",
};
export const CreateCompatibleModelsUnavailable = {
  ...story("createCompatibleModelsUnavailable"),
  name: "OpenAI-compatible model list unavailable",
};
export const CreateModelManual = { ...story("createModelManual"), name: "Enter another model ID" };
export const CreateGrantDenied = { ...story("createGrantDenied"), name: "Credential access retry" };
export const CreateInvalid = { ...story("createInvalid"), name: "Invalid JSON" };
export const CreateConflict = { ...story("createConflict"), name: "Provisioning conflict" };
export const CreateRefusalReason = {
  ...story("createRefusalReason"),
  name: "Provisioning refusal with a reason",
};
export const CreatePreflightTimeout = {
  ...story("createPreflightTimeout"),
  name: "Configuration check timed out",
};
export const CreateNameTaken = {
  ...story("createNameTaken"),
  name: "Agent name taken",
};
export const CreatePluginPreflightRefusal = {
  ...story("createPluginPreflightRefusal"),
  name: "Plugin refusal before anything is saved",
};
export const CreatePluginRefusal = {
  ...story("createPluginRefusal"),
  name: "Plugin refusal after the Configuration is saved",
};
export const CreateUnknown = { ...story("createUnknown"), name: "Provisioning outcome unknown" };

export const CreateStandardCodexPreset = {
  ...story("createStandardCodexPreset"),
  name: "Standard Codex credential choice",
};
export const CreateStandardCodexPresetMissingModel = {
  ...story("createStandardCodexPresetMissingModel"),
  name: "Standard Codex missing model",
};
export const CreatePresetRequiredFields = {
  ...story("createPresetRequiredFields"),
  name: "Preset required fields",
};
export const CreateStandardCodexPresetDraft = {
  ...story("createStandardCodexPresetDraft"),
  name: "Standard Codex draft with a new credential",
};
export const CreatePresetVariableRefused = story("createPresetVariableRefused");
export const CreatePresetVariableMarked = story("createPresetVariableMarked");
export const CreatePresetQuotedSettingRefused = story("createPresetQuotedSettingRefused");

export const RepositoryOne = story("createRepositories1");
export const RepositoryFive = story("createRepositories5");
export const RepositoryTwentyFive = story("createRepositories25");
export const RepositoryLargeCatalog = story("createRepositories140");
export const RepositoryExactSearch = story("createRepositoriesExactSearch");
export const RepositoryCustom = story("createRepositoriesCustom");
export const RepositoryPolicyConflict = story("createRepositoriesPolicyConflict");

export const NativePluginsUnrestricted = story("createNativePluginsUnrestricted");
export const NativePluginsAllowlist = story("createNativePluginsAllowlist");
export const NativePluginsEmptyAllowlist = story("createNativePluginsEmptyAllowlist");
export const NativePluginsCodexRoundTrip = story("createNativePluginsCodexRoundTrip");
export const NativePluginsDenyConflict = story("createNativePluginsDenyConflict");
export const NativePluginsDisabledEntry = story("createNativePluginsDisabledEntry");

export const CreateStandardOpenclawPreset = {
  ...story("createStandardOpenclawPreset"),
  name: "Standard OpenClaw preset",
};

export const CreatePresetNavigation = story("createPresetNavigation");

export const PresetVariableNavigation = story("presetVariableNavigation");

export const RepositoryNavigationOutage = story("createRepositoryNavigationOutage");

export const DefaultPresetLoading = story("createDefaultPresetLoading");
export const DefaultPresetFocus = {
  ...story("createDefaultPresetFocus", { openInNewTab: true }),
  name: "Focus while the default Preset loads",
};
export const DefaultPresetDenied = story("createDefaultPresetDenied");

export const ExistingFallbackPrimary = {
  ...story("createModelFallbackSelection"),
  name: "Choose an existing fallback as primary",
};

export const RosterModelPrimary = {
  ...story("createRosterModelSelection"),
  name: "Change a roster's shared primary model",
};

export const CreateOAuthStartNavigation = story("createOAuthStartNavigation");
