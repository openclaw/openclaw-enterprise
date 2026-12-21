import { story } from "./story.ts";

export const PluginsOAuthRevision = story("pluginsOAuthRevision");
export const PluginsApiKeySource = {
  ...story("pluginsApiKeySource"),
  name: "Imported skills with an API key Source",
};
export const CodexMixed = {
  ...story("detailCodexMixed"),
  name: "Skills and remote MCP with an API key",
};
export const CodexMcp = {
  ...story("detailCodexMcp"),
  name: "Remote MCP with an API key",
};
export const CodexPublicMcp = {
  ...story("detailCodexPublicMcp"),
  name: "Public MCP without server credentials",
};
export const CodexPublicMcpRejected = {
  ...story("detailCodexPublicMcpRejected"),
  name: "Public MCP requires an account",
};
export const OpenClawPublicMcp = {
  ...story("detailOpenClawPublicMcp"),
  name: "OpenClaw public MCP with tool approval",
};

export default { title: "Pages/Agent detail" };

export const SelectImportedRelease = story("pluginImportAgent");

export const Draft = story("draft");
export const Layout = story("agentDetailLayout");
export const NativeHeaderRefresh = story("nativeHeaderRefresh");
export const Automations = story("agentAutomations");
export const AuditLog = story("agentAudit");
export const AuditLogPhone = story("agentAudit", {
  name: "Audit log on phone",
  frameWidth: "390px",
  frameHeight: "844px",
});
export const AuditDecision = story("agentAuditDecision");
export const AuditEmpty = story("agentAuditEmpty");
export const AuditIncomplete = story("agentAuditIncomplete");
export const AuditLoading = story("agentAuditLoading");
export const AuditDenied = story("agentAuditDenied");
export const AuditContentDenied = story("agentAuditContentDenied");
export const AuditUnavailable = story("agentAuditUnavailable");
export const AutomationsEmpty = story("agentAutomationsEmpty");
export const AutomationsLoading = story("agentAutomationsLoading");
export const AutomationsGatewayUnavailable = story("agentAutomationsUnavailable");
export const AutomationsAccessDenied = story("agentAutomationsDenied");
export const AutomationCreateOutcomeUnknown = story("agentAutomationCreateOutcomeUnknown");
export const ChannelsAccessUnconfirmedOnRefocus = story("channelsAccessUnconfirmedOnRefocus", {
  openInNewTab: true,
});
export const EmptyDeployment = story("deploymentEmpty");
export const ListedVersionAccess = story("listedVersionAccess", { openInNewTab: true });
export const OlderVersionAccess = story("olderVersionAccess", { openInNewTab: true });
export const DeploymentSnapshotUnavailable = story("deploymentSnapshotUnavailable");
export const NewVersion = story("newVersion");
export const NetworkProxyEmpty = {
  ...story("networkProxyEmpty"),
  name: "Gateway Channel Proxy Empty",
};
export const NetworkProxySaved = {
  ...story("networkProxySaved"),
  name: "Gateway Channel Proxy Saved",
};
export const NetworkProxyValidation = {
  ...story("networkProxyValidation"),
  name: "Gateway Channel Proxy Validation",
};
export const NetworkProxySaveError = {
  ...story("networkProxySaveError"),
  name: "Gateway Channel Proxy Save Error",
};
export const NetworkProxyEnforcementUnavailable = {
  ...story("networkProxyEnforcementUnavailable"),
  name: "Gateway Channel Proxy Enforcement Unavailable",
};
export const NetworkProxyPermission = {
  ...story("networkProxyPermission"),
  name: "Gateway Channel Proxy Permission",
};
export const NetworkProxySourceLoading = {
  ...story("networkProxySourceLoading"),
  name: "Gateway Channel Proxy Sources Loading",
};
export const NetworkProxySourceError = {
  ...story("networkProxySourceError"),
  name: "Gateway Channel Proxy Sources Error",
};
export const FailedFirstVersion = story("failedFirstVersion");
export const EditCurrentConfiguration = story("editCurrentConfiguration");
export const CurrentConfigurationReader = story("currentConfigurationReader");
export const LimitedAgentOperator = story("limitedAgentOperator");
export const RuntimeStatusOnly = story("agentRuntimeStatusOnly");
export const HeaderActions = story("agentHeaderActions");
export const EarlierFailedVersion = story("earlierFailedVersion", { openInNewTab: true });
export const EarlierSupersededVersion = story("earlierSupersededVersion");
export const LongVersionHistory = story("longVersionHistory");
export const RetainedHarnessHistory = story("retainedHarnessHistory");
export const RetainedHarnessWithoutOverrides = story("retainedHarnessWithoutOverrides");
export const FirstDeployment = story("draftAutomaticCredentials");
export const ConfigurationEditor = {
  ...story("configurationEditor", {
    openInNewTab: true,
    instructions: "Open the preview in its own tab to check keyboard focus in a long draft.",
  }),
  name: "Edit Configuration",
};
export const ConfigurationSettings = story("configurationSettings");
export const ConfigurationSettingsEditing = story("configurationSettingsEditing");
export const ConfigurationSettingsSearch = story("configurationSettingsSearch");
export const ConfigurationSettingsSearchEmpty = story("configurationSettingsSearchEmpty");
export const ConfigurationSettingsUnknownKeys = story("configurationSettingsUnknownKeys");
export const ConfigurationSettingsUnavailable = story("configurationSettingsUnavailable");
export const ConfigurationSettingsRefused = story("configurationSettingsRefused");
export const ConfigurationSettingsMobile = story("configurationSettingsMobile");
export const GatewayConfigurationCredentialBinding = story("configurationGatewayCredentialBinding");
export const GatewaySourceLoading = story("configurationGatewaySourceLoading");
export const GatewaySourceDiscoveryDenied = story("configurationGatewaySourceDiscoveryDenied");
export const ConfigurationSaveRefused = story("configurationSaveRefused");
export const ConfigurationSaveUnconfirmed = story("configurationSaveUnconfirmed");
export const GatewayPasswordAccess = story("gatewayPasswordAccess");
export const GatewayPasswordEnabled = story("gatewayPasswordEnabled");
export const GatewayPasswordUnreadable = story("gatewayPasswordUnreadable");
export const SecretProviderAliasRefused = story("secretProviderAliasRefused");
export const PluginSecretInputUnreadable = story("pluginSecretInputUnreadable");
export const ConfigIncludeRefused = story("configIncludeRefused");
export const PluginEntryKeyVariantRefused = story("pluginEntryKeyVariantRefused");
export const OpenClawSandboxRefused = story("openClawSandboxRefused");
export const ProviderKeyVariantRefused = story("providerKeyVariantRefused");
export const PluginPolicyListRefused = story("pluginPolicyListRefused");
export const KubernetesEntryKeyVariantRefused = story("kubernetesEntryKeyVariantRefused");
export const CodexPluginsDisabledRefused = story("codexPluginsDisabledRefused");
export const TrustedProxyAllowUsersRefused = story("trustedProxyAllowUsersRefused");
export const CodexGatewayPasswordMissingRefused = story("codexGatewayPasswordMissingRefused");
export const KubernetesEntryKeyVariantChecking = story("kubernetesEntryKeyVariantChecking");
export const KubernetesEntryKeyVariantCreateDenied = story("kubernetesEntryKeyVariantCreateDenied");
export const GatewayPasswordAllowlistOmits = story("gatewayPasswordAllowlistOmits");
export const GatewayPasswordSaveDenied = story("gatewayPasswordSaveDenied");
export const GatewayPasswordSaving = story("gatewayPasswordSaving");
export const GatewaySafety = story("gatewaySafety");
export const GatewaySafetyStrict = story("gatewaySafetyStrict");
export const GatewaySafetyRejectSteering = story("gatewaySafetyRejectSteering");
export const GatewaySafetyReader = story("gatewaySafetyReader");
export const PluginsDraft = story("pluginsDraft");
export const SlackMcpTools = {
  ...story("slackMcpTools"),
  name: "Choose tools for a connected Slack account",
};
export const SlackMcpAccountRecovery = {
  ...story("slackMcpAccountRecovery"),
  name: "Recover a Slack account after access is restored",
};
export const SlackMcpBoundAgentDiscovery = story("slackMcpBoundAgentDiscovery");
export const SlackMcpSavedToolsUnavailable = story("slackMcpSavedToolsUnavailable");
export const ReportsPluginAccount = story("reportsPluginAccount");
export const MicrosoftGraphTemplates = story("microsoftGraphTemplates");
export const PluginAccountConsent = story("pluginAccountConsent");
export const PluginAccountConsentMultipleClients = story("pluginAccountConsentMultipleClients");
export const PluginAccountConsentNoClients = story("pluginAccountConsentNoClients");
export const PluginAccountConsentClientsLoading = story("pluginAccountConsentClientsLoading");
export const PluginAccountConsentClientsFailed = story("pluginAccountConsentClientsFailed");
export const PluginAccountConsentStartFailed = story("pluginAccountConsentStartFailed");
export const PluginAccountConsentStartDelayed = story("pluginAccountConsentStartDelayed");
export const PluginAccountTemplateCreate = story("pluginAccountTemplateCreate");
export const PluginAccountTemplateMember = story("pluginAccountTemplateMember");
export const PluginAccountTemplateNeedsClient = story("pluginAccountTemplateNeedsClient");
export const PluginsSetupFocus = story("pluginsSetupFocus");
export const PluginsPrefetchReturn = story("pluginsPrefetchReturn");
export const PluginsSearchWhileLoading = story("pluginsSearchWhileLoading");
export const PluginsConfiguredWhileLoading = story("pluginsConfiguredWhileLoading");
export const PluginsAvailableWhileLoading = story("pluginsAvailableWhileLoading");
export const PluginsUpdateDenied = story("pluginsUpdateDenied");
export const DraftReader = story("draftReader");
export const DraftSourcesOperateDenied = story("draftSourcesOperateDenied");
export const PluginsToolRefusal = story("pluginsToolRefusal");
export const PluginsDetailIdentityRefused = story("pluginsDetailIdentityRefused");
export const PluginsCatalogConflict = story("pluginsCatalogConflict");
export const PluginsDetailsConflict = story("pluginsDetailsConflict");
export const PluginsAgentDeleting = story("pluginsAgentDeleting");
export const PluginApproversInherited = story("pluginApproversInherited");
export const SavedToolPolicyWhileLoading = story("savedToolPolicyWhileLoading", {
  openInNewTab: true,
});
export const PluginApproversOverrides = story("pluginApproversOverrides");
export const PluginApproversLookup = story("pluginApproversLookup");
export const PluginApproversDirectoryUnavailable501 = story(
  "pluginApproversDirectoryUnavailable501",
);
export const PluginsAdmitted = story("pluginsAdmitted");
export const NativeSlackSigningBinding = story("nativeSlackSigningBinding");
export const InvalidConfiguration = {
  ...story("invalidConfiguration"),
  name: "Invalid Configuration JSON",
};
export const InvalidConfigurationInvisibleCharacters = story(
  "invalidConfigurationInvisibleCharacters",
);
export const InvalidConfigurationCurlyQuotes = story("invalidConfigurationCurlyQuotes");
export const ConfigurationChangedElsewhereMerged = story("configurationChangedElsewhereMerged");
export const ConfigurationConflictFocus = story("configurationConflictFocus");
export const Admitted = story("admitted");
export const RepositoryAccessRedeployRequired = story("repositoryAccessRedeployRequired");
export const RepositoryDraft = {
  ...story("repositoryDraft"),
  name: "Repository access in new version",
};
export const RepositoryAdmitted = {
  ...story("repositoryAdmitted"),
  name: "Repository access in current version",
};
export const DeploymentPending = story("deploymentPending");
export const DeploymentPendingTabs = story("deploymentPendingTabs", { openInNewTab: true });
export const DeploymentDeferred = story("deploymentDeferred");
export const DeploymentRetrying = story("deploymentRetrying");
export const DeploymentRunning = story("deploymentRunning");
export const DeploymentRunningActivates = story("deploymentRunningActivates");
export const DeploymentCompletionFocus = {
  ...story("deploymentCompletionFocus", { openInNewTab: true }),
  name: "Diagnostics focus when deployment completes",
};
export const DeploymentRefreshFocus = {
  ...story("deploymentRefreshFocus", { openInNewTab: true }),
  name: "Refresh deployment focus when a newer version appears",
};
export const DeploymentReplacementFold = {
  ...story("deploymentReplacementFold", { openInNewTab: true }),
  name: "Fold deployment details while a newer version loads",
};
export const DeploymentCompletesRereadFails = story("deploymentCompletesRereadFails");
export const DeploymentStatusReadRecovers = {
  ...story("deploymentStatusReadRecovers"),
  name: "New version in progress, one status read fails",
};
export const DeploymentRecordRefused = {
  ...story("deploymentRecordRefused"),
  name: "Selected record refusal clears shared evidence",
};
export const DeploymentActivityLoading = story("deploymentActivityLoading");
export const CurrentVersionDuringDeployment = story("currentVersionDuringDeployment");
export const DeploymentFailed = story("deploymentFailed");
export const DeploymentFailedStatusOnly = story("deploymentFailedStatusOnly");
export const SandboxLost = story("sandboxLost");
export const SandboxRunning = story("sandboxRunning");
export const SandboxStatusUnknown = story("sandboxStatusUnknown");
export const AgentHeader = story("agentHeader");
export const AgentHeaderMobile = story("agentHeaderMobile");
export const AgentHeaderNoClipboard = story("agentHeaderNoClipboard");
export const DraftCredentialRejected = story("draftCredentialRejected");
export const DraftRetiredSetting = story("draftRetiredSetting");
export const CredentialRejectedBindingEditor = story("credentialRejectedBindingEditor");
export const CredentialRejectedSourceOperateDenied = story("credentialRejectedSourceOperateDenied");
export const DeploymentFailedLogsFromDraft = story("deploymentFailedLogsFromDraft");
export const DeploymentModelProbeFailed = story("deploymentModelProbeFailed");
export const DeploymentFailureFocus = story("deploymentFailureFocus", { openInNewTab: true });
export const DeploymentFailsWhileWatching = story("deploymentFailsWhileWatching");
export const DeploymentModelProbeRetried = story("deploymentModelProbeRetried");
export const DeploymentModelProbeFailedReadOnly = story("deploymentModelProbeFailedReadOnly");
export const DeploymentModelProbeFailedDeployOnly = story("deploymentModelProbeFailedDeployOnly");
export const DeploymentModelProbeFailedConfigurationEditor = story(
  "deploymentModelProbeFailedConfigurationEditor",
);
export const DeploymentFailedDeployAgain = story("deploymentFailedDeployAgain");
export const DeploymentFailedDeployAgainUnreadable = story("deploymentFailedDeployAgainUnreadable");
export const DeploymentFailedAdmissionUnavailable = story("deploymentFailedAdmissionUnavailable");
export const DeploymentFailedSnapshotConflict = story("deploymentFailedSnapshotConflict");
export const DeploymentFailedCodexPolicy = story("deploymentFailedCodexPolicy");
export const DeploymentFailedCodexRequirementsSize = story("deploymentFailedCodexRequirementsSize");
export const DeploymentFailedGatewayCredentialDelivery = story(
  "deploymentFailedGatewayCredentialDelivery",
);
export const DeploymentFailedGatewayConfiguration = story("deploymentFailedGatewayConfiguration");
export const DeploymentFailedStoredInconsistent = story("deploymentFailedStoredInconsistent");
export const DeploymentModelProbeFailedDeployOnlyUnreadable = story(
  "deploymentModelProbeFailedDeployOnlyUnreadable",
);
export const DeploymentFailedAfterSelection = story("deploymentFailedAfterSelection");
export const DeploymentStopped = story("deploymentStopped");
export const DeploymentSuperseded = story("deploymentSuperseded");
export const DeploymentSucceeded = story("deploymentSucceeded", { openInNewTab: true });
export const DeploymentRetiredOnRefocus = story("deploymentRetiredOnRefocus", {
  openInNewTab: true,
});
export const DeploymentUnavailable = story("deploymentUnavailable");
export const DiagnosticsSuccess = story("diagnosticsSuccess");
export const DiagnosticsFast = story("diagnosticsFast");
export const DiagnosticsNoSlack = story("diagnosticsNoSlack");
export const DiagnosticsReader = story("diagnosticsReader");
export const DangerZoneTabs = story("dangerZoneTabs");
export const DangerZoneReader = story("dangerZoneReader");
export const DiagnosticsRefused = story("diagnosticsRefused");
export const DiagnosticsUnknown = story("diagnosticsUnknown");
export const DiagnosticsUnavailable = story("diagnosticsUnavailable");
export const RuntimeLogs = story("runtimeLogs");
export const RuntimeLogsSlowFirstStatus = story("runtimeLogsSlowFirstStatus");
export const RuntimeLogsSlowTabClick = story("runtimeLogsSlowTabClick");
export const RuntimeLogsStartupWarnings = story("runtimeLogsStartupWarnings");
export const RuntimeLogsDedicatedPods = story("runtimeLogsDedicatedPods");
export const RuntimeLogsMissingAgentPod = story("runtimeLogsMissingAgentPod");
export const RuntimeLogsNoPod = story("runtimeLogsNoPod");
export const RuntimeLogsReplacedVersion = story("runtimeLogsReplacedVersion");
export const RuntimeLogsFailedRedeploy = story("runtimeLogsFailedRedeploy");
export const RuntimeLogsFilteredDownload = story("runtimeLogsFilteredDownload");
export const RuntimeLogsRateLimited = story("runtimeLogsRateLimited");
export const RuntimeLogsRefreshRateLimited = story("runtimeLogsRefreshRateLimited");
export const RuntimeLogsSourceSwitchAfterRateLimit = story("runtimeLogsSourceSwitchAfterRateLimit");
export const RuntimeLogsDenied = story("runtimeLogsDenied");
export const RuntimeLogPodReplaced = story("runtimeLogPodReplaced");
export const RuntimeLogAccessLost = story("runtimeLogAccessLost");
export const RuntimeLogDownloadRefused = story("runtimeLogDownloadRefused");
export const RuntimeStatusAccessLost = story("runtimeStatusAccessLost");
export const RuntimeStatusAccessRestored = story("runtimeStatusAccessRestored");
export const RuntimeLogTextDenied = story("runtimeLogTextDenied");
export const RuntimeLogsReaderDownload = story("runtimeLogsReaderDownload");
export const RuntimeLogsReaderNoPodDownload = story("runtimeLogsReaderNoPodDownload");
export const RuntimeLogsClusterRbac = story("runtimeLogsClusterRbac");
export const AgentMissing = { ...story("agentMissing"), name: "Agent unavailable" };
export const AgentReadInterrupted = {
  ...story("agentReadInterrupted", { openInNewTab: true }),
  name: "Retry a direct Agent link",
};
export const AgentReadUnavailableOnRefocus = {
  ...story("agentReadUnavailableOnRefocus", { openInNewTab: true }),
  name: "Retry an Agent read on tab return",
};
export const ConfigurationError = {
  ...story("configurationError"),
  name: "Configuration unavailable",
};
export const ConfigurationReadDeniedReloadRefocus = {
  ...story("configurationReadDeniedReloadRefocus"),
  name: "Configuration read denied across reload and refocus",
};
export const ConfigurationReadInterruptedOnRefocus = {
  ...story("configurationReadInterruptedOnRefocus", { openInNewTab: true }),
  name: "Recover a Configuration read on tab return",
};
export const ConfigurationReadUnavailableOnRefocus = {
  ...story("configurationReadUnavailableOnRefocus", { openInNewTab: true }),
  name: "Retry an unavailable Configuration on tab return",
};
export const UnreadableAgentConfiguration = story("unreadableAgentConfiguration");
export const UnreadableRevisionConfiguration = story("unreadableRevisionConfiguration");
export const RevisionError = { ...story("revisionError"), name: "Revision history unavailable" };
export const RevisionRejected = story("revisionRejected");
export const DeployDenied = { ...story("deployDenied"), name: "Deployment denied" };
export const TabLinkUnavailable = {
  ...story("tabLinkUnavailable"),
  name: "Link to an unavailable tab",
};
export const DeploySourceOperateDenied = {
  ...story("deploySourceOperateDenied"),
  name: "Deployment needs Credential Source operate",
};
export const DeploySourceOperateGrantedOnRefocus = {
  ...story("deploySourceOperateGrantedOnRefocus", { openInNewTab: true }),
  name: "Deployment regains Credential Source operate on refocus",
};
export const DeployInProgress = { ...story("deployInProgress"), name: "Deployment in progress" };
export const DeployHoldsNavigation = {
  ...story("deployHoldsNavigation"),
  name: "Deployment holds navigation",
};
export const DeployRefusedBeforeAdmission = {
  ...story("deployRefusedBeforeAdmission"),
  name: "Deployment refused before admission",
};
export const DeployOutcomeUnknown = {
  ...story("deployOutcomeUnknown"),
  name: "Deployment outcome unknown",
};
export const DeployRefusedSetting = {
  ...story("deployRefusedSetting"),
  name: "Deployment refused by a Configuration setting",
};
export const DeployRequiresStop = {
  ...story("deployRequiresStop"),
  name: "Stop required before deploying a new version",
};
export const DeployStopAlreadyRequested = {
  ...story("deployStopAlreadyRequested"),
  name: "Stop already requested",
};
export const DeployOpensVersion = {
  ...story("deployOpensVersion"),
  name: "Deployment opens the new version",
};
export const DeployAgentPrincipalDenied = {
  ...story("deployAgentPrincipalDenied"),
  name: "Deployment denied for the Agent's service principal",
};
export const DeploySandboxPolicyReadDenied = story("deploySandboxPolicyReadDenied");

export const RepositoryEditor = story("repositoryEditor");
export const RepositoryCollaborator = story("repositoryCollaborator");
export const RepositoryCollaboratorSaved = story("repositoryCollaboratorSaved");
export const RepositoryCollaboratorReadOnly = story("repositoryCollaboratorReadOnly");
export const StaleGitHubAccountClear = {
  ...story("staleGitHubAccountClear"),
  name: "Reload after a stale GitHub account Clear",
};
export const StaleRepositorySelection = {
  ...story("staleRepositorySelection"),
  name: "Reload after a stale repository selection Save",
};
export const RepositoryApprovalConflict = {
  ...story("repositoryApprovalConflict"),
  name: "Review GitHub choices after a refused save",
};
export const RepositoryEditorUpdateDenied = story("repositoryEditorUpdateDenied");
export const RepositoryEditorNotConfigured = story("repositoryEditorNotConfigured");
export const RepositoryEditorNotConfiguredMember = story("repositoryEditorNotConfiguredMember");
export const RepositoryEditorLoading = story("repositoryEditorLoading");
export const RepositoryEditorSaveRefused = story("repositoryEditorSaveRefused");
export const ConfigurationNavigation = story("configurationNavigation");

export const RevisionDeployDenied = {
  ...story("revisionDeployDenied"),
  name: "New version deployment denied",
};
export const RevisionCredentialsMissing = {
  ...story("revisionCredentialsMissing"),
  name: "New version missing credentials",
};

export const Sharing = { ...story("agentSharing") };
export const SharingRequiredFields = { ...story("agentSharingRequiredFields") };
export const PluginsRequiredFields = { ...story("agentPluginsRequiredFields") };
export const AuthenticationRequiredFields = { ...story("agentAuthenticationRequiredFields") };
export const AgentProviderMethod = story("agentProviderMethod");
export const WorkspaceRequiredFields = { ...story("agentWorkspaceRequiredFields") };
export const SharingGranted = { ...story("agentSharingGranted") };
export const SharingReadFailed = story("agentSharingReadFailed");
export const DirectGrantRoster = story("agentDirectGrantRoster");
export const DirectGrantNamesDenied = story("agentDirectGrantNamesDenied");
export const DirectGrantRoleUnavailable = story("agentDirectGrantRoleUnavailable");
export const SharingHoldsNavigation = { ...story("agentSharingHoldsNavigation") };
export const SharingHoldsAfterDelete = { ...story("agentSharingHoldsAfterDelete") };
export const SharingRemoved = { ...story("agentSharingRemoved") };
export const SharingDenied = { ...story("agentSharingDenied") };
export const SharingRefusedOnReturn = { ...story("agentSharingRefusedOnReturn") };
export const SharingRegranted = { ...story("agentSharingRegranted") };
export const SharingUnknown = { ...story("agentSharingUnknown") };
export const CurrentVersionHidden = story("agentCurrentVersionHidden");
export const CurrentVersionHiddenLogs = story("agentCurrentVersionHiddenLogs");
export const CurrentVersionHiddenLogsStopped = story("agentCurrentVersionHiddenLogsStopped");

export const BootstrapFailureCleanupPending = story("deploymentBootstrapCleanup");
export const BootstrapContainerStatusAndLogs = story("runtimeBootstrapContainers");

export const PolicyDenials = story("policyDenials");
export const PolicyRepositoryLimits = story("policyRepositoryLimits");
export const PolicyUnicodeExecutable = story("policyUnicodeExecutable");
export const PolicyDenialsMany = story("policyDenialsMany");
export const PolicyRulesPopulated = story("policyRulesPopulated");
export const PolicyDenialsEmpty = story("policyDenialsEmpty");
export const PolicyDenialsDisabled = story("policyDenialsDisabled");
export const PolicyDenialsUnsupported = story("policyDenialsUnsupported");
export const PolicyDenialsNoSandboxDriver = story("policyDenialsNoSandboxDriver");
export const PolicyDenialsGap = story("policyDenialsGap");
export const PolicyDenialsMissingMetadata = story("policyDenialsMissingMetadata");
export const PolicyDenialsFailed = story("policyDenialsFailed");
export const PolicyApplicationCeilingChanged = story("policyApplicationCeilingChanged");
export const PolicyDenialsApplyRejected = story("policyDenialsApplyRejected");
export const PolicyDenialsApplyDenied = story("policyDenialsApplyDenied");
export const PolicyIncompletePreview = story("policyIncompletePreview");
export const PolicyUnconfirmedSave = story("policyUnconfirmedSave");
export const PolicyDenialsEditDenied = story("policyDenialsEditDenied");
export const PolicyDenialsCeilingDenied = story("policyDenialsCeilingDenied");
export const PolicyDenialsSuggestionsUnavailable = story("policyDenialsSuggestionsUnavailable");
export const PolicyDenialsReadDenied = story("policyDenialsReadDenied");
export const PolicyDenialsLoading = story("policyDenialsLoading");
export const PolicyDenialsNoCredential = story("policyDenialsNoCredential");
export const PolicyDenialsProtected = story("policyDenialsProtected");
export const PolicyWholeAgentBox = story("policyWholeAgentBox");
export const PolicyDenialsWithheldOne = story("policyDenialsWithheldOne");
export const PolicyDenialsWithheldMany = story("policyDenialsWithheldMany");

export const ConfigurationInvalid = story("policyConfigurationInvalid");
export const ConfigurationConflict = story("policyConfigurationConflict");

export const ConfigurationAlternateDriver = story("policyConfigurationAlternate");
export const ConfigurationDiscoveryLoading = story("policyConfigurationLoading");
export const ConfigurationDiscoveryDenied = story("policyConfigurationDenied");
export const ConfigurationStalePreview = story("policyConfigurationStale");
export const ConfigurationRefreshRace = story("policyConfigurationRefresh");
export const ConfigurationJsonFallback = story("policyConfigurationJson");

export const ConfigurationOwnerDenied = story("policyConfigurationHidden");

export const PolicySuggestionsExpanded = story("policySuggestionsExpanded");
export const PolicySavedForLater = story("policySavedForLater");
export const PolicyApplying = story("policyApplying");
export const PolicyApplied = story("policyApplied");
export const PolicyRetryApplication = story("policyRetryApplication");
export const PolicyEditingAdminDenied = story("policyEditingAdminDenied");
export const PolicyNoNetworkLimits = story("policyNoNetworkLimits");

export const AuthenticationReadDenied = {
  ...story("authenticationReadDenied"),
  name: "Authentication Save read denied",
};
export const ConfigurationSaveReadDenied = {
  ...story("configurationSaveReadDenied"),
  name: "Configuration Save read denied",
};

export const HarnessOverrides = story("harnessOverrides");
export const HarnessStartupDestination = story("harnessStartupDestination");
export const HarnessEmbeddedDestination = story("harnessEmbeddedDestination");
export const HarnessDeliveryUnavailable = story("harnessDeliveryUnavailable");

export const HarnessDeploymentPending = story("harnessDeploymentPending");
export const HarnessDeploymentDenied = story("harnessDeploymentDenied");
