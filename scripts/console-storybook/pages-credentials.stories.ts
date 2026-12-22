import { story } from "./story.ts";

export default { title: "Pages/Credentials" };

export const CredentialSources = {
  ...story("credentialsSourceInventory", {
    instructions:
      "Check that Repository access and Unfinished support login both show Registering. Disconnect the unfinished OAuth login and confirm that Repository access stays visible. Open Create Credential Source. If you Tab to Cancel while templates load, focus should stay there when the form appears. Press Enter to close the dialog.",
  }),
  name: "Credentials",
};
export const CredentialSourcesMobile = story("credentialsSourceInventory", {
  name: "Credentials on mobile",
  frameWidth: "390px",
  frameHeight: "844px",
});
export const CredentialSourcesEmpty = {
  ...story("credentialsSourceEmpty"),
  name: "No readable Credential Sources",
};
export const CredentialSourcesLoading = {
  ...story("credentialsSourceLoading"),
  name: "Credential Sources loading",
};
export const CredentialSourcesDenied = {
  ...story("credentialsSourceReadDenied"),
  name: "Credential Source inventory denied",
};
export const CreateCredentialSource = story("credentialsSourceCreate");
export const CreateStaticCredential = story("credentialsSourceStatic");
export const EnrollGitHubRepositoryToken = story("credentialsRepositoryToken");
export const CreateCodexOAuthSource = story("credentialsSourceCodexOAuth");
export const CreateOAuthTemplateSource = story("credentialsSourceOAuthTemplate");
export const GoogleWorkspaceScopes = story("credentialsGoogleWorkspaceScopes");
export const SharedMcpScope = story("credentialsSharedMcpScope");
export const OAuthTemplateWithoutClient = story("credentialsSourceOAuthNoClient");
export const ReplaceStaticSourceValue = story("credentialsSourceReplaceValue");
export const SourceDeleteBlockedByReference = story("credentialsSourceDeleteReferenced");
export const OAuthDisconnectDenied = story("credentialsSourceDisconnectDenied");
export const OAuthAccountOwnerDisconnect = story("credentialsSourceOwnerDisconnect");
export const CredentialSourceCreatedUnreadable = story("credentialsSourceCreatedUnreadable");
export const CredentialSourceCreatedInventoryDenied = story(
  "credentialsSourceCreatedInventoryDenied",
);
export const CredentialSourceTemplatesUnavailable = story("credentialsSourceTemplatesUnavailable");
export const CredentialSourceCreateUnknown = story("credentialsSourceCreateUnknown");
export const CredentialSourceCreateConflictUnknown = story(
  "credentialsSourceCreateConflictUnknown",
);
export const CredentialSourceCreateDenied = story("credentialsSourceCreateDenied");

export const ConnectionTemplates = story("credentialsTemplateCatalog");
export const ImportTemplate = story("credentialsImportTemplate");
export const OAuthJwtBearer = story("credentialsJwtBearer", {
  name: "OAuth JWT Bearer",
  instructions:
    "Switch from JWT Bearer to Authorization Code and back. Choose Use Google service account settings. Enter a name, scopes and destination, then save. Edit the Template and check that Grant type is locked. Set another token URL. Change the subject and scope placement, save and reopen to check the new version. This story simulates Template storage, not token exchange.",
});
export const EditWorkspaceServers = story("credentialsEditWorkspaceServers");
export const ImportSharedMcp = story("credentialsImportSharedMcp");
export const ImportGoogleWorkspace = story("credentialsImportGoogleWorkspace");
export const PluginTemplatePrefill = story("credentialsPluginTemplatePrefill");
export const PluginTemplateEdit = story("credentialsPluginTemplateEdit");
export const ConnectionTemplatesMobile = story("credentialsTemplateCatalog", {
  name: "Connection templates on mobile",
  frameWidth: "390px",
  frameHeight: "844px",
});
export const CreateStaticTemplate = story("credentialsStaticTemplateCreate");
export const WorkloadIdentityTemplate = story("credentialsWorkloadIdentityTemplate");
export const OpenShellWorkloadIdentity = story("credentialsOpenShellWorkloadIdentity");
export const EditStaticTemplate = story("credentialsStaticTemplateEdit");
export const GoogleOAuthTemplate = story("credentialsGoogleTemplate");
export const UnconfirmedTemplateSave = story("credentialsUnconfirmedTemplate");
export const ManualOAuthTemplate = story("credentialsManualTemplate");
export const ManualOAuthTemplateMethods = story("credentialsManualTemplateMethods");
export const ManualSharedCallback = story("credentialsManualSharedCallback");
export const McpWithoutIssuer = story("credentialsMcpWithoutIssuer");
export const ChooseTemplateAvailability = story("credentialsTemplateWithoutNamespace");
export const RequestedScopes = story("credentialsRequestedScopes");
export const DiscoveredMcpTemplate = story("credentialsMcpDiscovery");
export const McpDiscoveryUnavailable = story("credentialsMcpDiscoveryError");
export const OAuthClientCatalog = story("credentialsOAuthClientCatalog");
export const OAuthClientCatalogMobile = story("credentialsOAuthClientCatalog", {
  name: "Credential clients on mobile",
  frameWidth: "390px",
  frameHeight: "844px",
});
export const DeleteConnectionTemplate = story("credentialsDeleteTemplate");
export const OAuthClientInUse = story("credentialsReferencedClient");
export const RegisterOAuthClient = story("credentialsRegisterOAuthClient");
export const RegisterGoogleOAuthClient = story("credentialsRegisterGoogleClient");
export const RegisterMcpOAuthClient = story("credentialsRegisterFromMcp");
export const MissingPublicOrigin = story("credentialsCallbackUnavailable");
export const RegisterGitHubApp = story("credentialsRegisterGitHubApp");
export const DiscoverGitHubApp = story("credentialsDiscoverGitHubApp");
export const NoGitHubInstallations = story("credentialsDiscoverEmpty");
export const GitHubPreviewFailed = story("credentialsDiscoverFailed");
export const ManageGitHubRepositories = story("credentialsManageGitHub");
export const OpenShellDiscoveryUnavailable = story("credentialsGitHubUnavailable");
export const VerifyingGitHubApp = story("credentialsDiscoverLoading");
export const RegisterOpenShellGitHubApp = story("credentialsOpenShellGitHub");
export const GitHubAppVerificationFailed = story("credentialsGitHubAppVerificationFailed");
export const RotateGitHubAppKey = story("credentialsRotateGitHubApp");
export const RotateAfterApprovalChange = story("credentialsRotateAfterApprovalChange");
export const MemberAccess = story("credentialsMemberAccess");

export const CredentialsWorkloadIdentity = story("credentialsWorkloadIdentity");
