# API cheat sheet

<!-- Generated from packages/contracts/openapi/occ-api.openapi.json. Do not edit directly. -->

## Table of contents

- [Authentication accounts](#authentication-accounts)
- [Authentication sessions](#authentication-sessions)
- [Service API keys](#service-api-keys)
- [Authentication](#authentication)
- [Installation](#installation)
- [Namespaces](#namespaces)
- [Agents](#agents)
- [Agent deployments](#agent-deployments)
- [Agent revisions](#agent-revisions)
- [Agent runtime credentials](#agent-runtime-credentials)
- [Agent workspace files](#agent-workspace-files)
- [Configurations](#configurations)
- [IAM access bindings](#iam-access-bindings)
- [IAM roles](#iam-roles)
- [IAM service principals](#iam-service-principals)
- [Service accounts](#service-accounts)
- [Service account credentials](#service-account-credentials)
- [Backends](#backends)
- [Connections](#connections)
- [Credential sources](#credential-sources)
- [Presets](#presets)

## Operations

### Authentication accounts

- [`getAuthAccount`](../api.md#get-apiauthaccountsuserid): Inspect current human account state.
- [`createAuthAccount`](../api.md#post-apiauthaccounts): Create a local auth account as an Installation administrator.
- [`attachGoogleIdentity`](../api.md#post-apiauthaccountsuseridprovidersgoogle): Attach an exact Google identity to an existing account.
- [`attachNamedOidcIdentity`](../api.md#post-apiauthaccountsuseridprovidersoidcproviderkey): Attach an OIDC identity by provider key, issuer and client ID.
- [`attachOidcIdentity`](../api.md#post-apiauthaccountsuseridprovidersoidc): Attach an OIDC identity in single-provider flat mode.
- [`detachAuthMethod`](../api.md#post-apiauthaccountsuseridmethodsmethodiddetach): Detach an external sign-in identity from an account.
- [`disableAuthAccount`](../api.md#post-apiauthaccountsuseriddisable): Disable a human account.
- [`enableAuthAccount`](../api.md#post-apiauthaccountsuseridenable): Re-enable a disabled human account.
- [`enrolAuthAccount`](../api.md#post-apiauthaccountsuseridenrol): Enrol an existing account that activation skipped.
- [`revokeAuthAccountSessions`](../api.md#post-apiauthaccountsuseridrevoke): Revoke all sessions for a human account.

### Authentication sessions

- [`getAuthSession`](../api.md#get-apiauthsession): Inspect authentication without revealing session tokens.
- [`signInEmail`](../api.md#post-apiauthsigninemail): Sign in with email and password.
- [`signOut`](../api.md#post-apiauthsignout): Sign out of the current session.

### Service API keys

- [`listServiceKeys`](../api.md#get-apiauthservicekeys): List service API key metadata for a ServicePrincipal.
- [`createServiceKey`](../api.md#post-apiauthservicekeys): Issue a service API key.
- [`revokeServiceKey`](../api.md#delete-apiauthservicekeyskeyid): Revoke a service API key.

### Authentication

- [`listAgentAccountDisplayNames`](../api.md#get-namespacesnamespaceidagentsagentidaccessdisplaynames): Read human account display names for direct bindings to one Agent.
- [`completeGoogleSignIn`](../api.md#get-apiauthprovidersgooglecallback): Complete an enrolled Google sign-in.
- [`completeNamedOidcSignIn`](../api.md#get-apiauthprovidersoidcproviderkeycallback): Complete an enrolled named OIDC sign-in.
- [`completeOidcSignIn`](../api.md#get-apiauthprovidersoidccallback): Complete an enrolled OIDC sign-in.
- [`getAuthProviders`](../api.md#get-apiauthproviders): List configured browser sign-in methods.
- [`getAuthRecovery`](../api.md#get-apiauthrecovery): Inspect the recovery account designation.
- [`getScimConfiguration`](../api.md#get-apiauthscim): Inspect SCIM configuration and prerequisites.
- [`confirmGoogleSignIn`](../api.md#post-apiauthprovidersgoogleresult): Confirm which session a Google sign-in created.
- [`confirmNamedOidcSignIn`](../api.md#post-apiauthprovidersoidcproviderkeyresult): Confirm which session a named OIDC sign-in created.
- [`confirmOidcSignIn`](../api.md#post-apiauthprovidersoidcresult): Confirm which session an OIDC sign-in created.
- [`disableScim`](../api.md#post-apiauthscimdisable): Disable SCIM and resume the configured OIDC sign-in enrollment rules.
- [`disableScimGroups`](../api.md#post-apiauthscimgroupsdisable): Pause group synchronization and retain memberships.
- [`enableScim`](../api.md#post-apiauthscimenable): Enable SCIM provisioning.
- [`enableScimGroups`](../api.md#post-apiauthscimgroupsenable): Enable directory group synchronization.
- [`issueScimToken`](../api.md#post-apiauthscimtokenissue): Issue the first SCIM bearer token.
- [`replaceAuthRecovery`](../api.md#post-apiauthrecovery): Move the recovery designation to another Installation administrator.
- [`revokeScimToken`](../api.md#post-apiauthscimtokenrevoke): Revoke the SCIM bearer token.
- [`rotateScimToken`](../api.md#post-apiauthscimtokenrotate): Rotate the SCIM bearer token.
- [`startGoogleSignIn`](../api.md#post-apiauthprovidersgooglestart): Start Google sign-in for an enrolled account.
- [`startNamedOidcSignIn`](../api.md#post-apiauthprovidersoidcproviderkeystart): Start named OIDC sign-in for an enrolled account.
- [`startOidcSignIn`](../api.md#post-apiauthprovidersoidcstart): Start OIDC sign-in for an enrolled account.

### Installation

- [`listInstallationPluginReleases`](../api.md#get-pluginreleases): List bundled plugins and Installation releases.
- [`listModelProviders`](../api.md#get-modelproviders): List Installation model providers.
- [`listUsableModelProviders`](../api.md#get-namespacesnamespaceidmodelproviders): List the model providers available when creating an Agent.
- [`discoverInstallationConfigurations`](../api.md#get-installationdriverconfigurations): Inspect selected Driver accepted startup values and configuration schemas.
- [`getInstallation`](../api.md#get-installation): Get the singleton Installation.
- [`getInstallationAgentSystemPrompt`](../api.md#get-installationagentsystemprompt): Get the effective Agent system prompt template for future deployments.
- [`getInstallationAuditCapturePolicy`](../api.md#get-installationauditcapturepolicy): Get the Installation audit capture policy.
- [`getInstallationAuditDeliveryHealth`](../api.md#get-installationauditdeliveryhealth): Get this controller process's audit writer and cleanup health.
- [`getInstallationAuditRetentionPolicy`](../api.md#get-installationauditretentionpolicy): Get configured audit retention without changing evidence.
- [`getInstallationAuditStorageStatus`](../api.md#get-installationauditstoragestatus): Get current audit storage usage and effective writer thresholds.
- [`getInstallationDeploymentInventory`](../api.md#get-installationdeploymentinventory): Get the complete authorized Agent deployment inventory.
- [`getInstallationPluginReleaseDetails`](../api.md#get-pluginreleasesdetails): Read a published plugin’s artwork, skill instructions and MCP endpoints.
- [`getInstallationSandboxNetworkPolicyCeiling`](../api.md#get-installationsandboxnetworkpolicyceiling): Get the Installation network policy ceiling.
- [`getModelProvider`](../api.md#get-modelprovidersmodelproviderid): Read a model provider.
- [`getObservability`](../api.md#get-observability): Get the configured external observability destination.
- [`bootstrapInstallation`](../api.md#post-installationbootstrap): Bootstrap the singleton Installation.
- [`createModelProvider`](../api.md#post-modelproviders): Create an Installation model provider.
- [`updateInstallationAgentSystemPrompt`](../api.md#put-installationagentsystemprompt): Set the Agent system prompt template for future deployments.
- [`updateInstallationAuditCapturePolicy`](../api.md#put-installationauditcapturepolicy): Set explicit Installation audit capture bounds.
- [`updateInstallationAuditRetentionPolicy`](../api.md#put-installationauditretentionpolicy): Set version-checked audit metadata retention.
- [`updateInstallationSandboxNetworkPolicyCeiling`](../api.md#put-installationsandboxnetworkpolicyceiling): Update the Installation network policy ceiling.
- [`updateModelProvider`](../api.md#put-modelprovidersmodelproviderid): Replace model provider settings if the saved fingerprint matches.
- [`discoverInstallationPluginReleaseTools`](../api.md#post-pluginreleasestools): List public MCP tools at a published plugin endpoint without sending credentials.
- [`listInstallationPluginMarketplace`](../api.md#post-pluginreleasesmarketplace): List plugins in an uploaded archive or public GitHub repository.
- [`previewInstallationPluginRelease`](../api.md#post-pluginreleasespreview): Preview an upload, public GitHub plugin or remote MCP URL.
- [`publishInstallationPluginRelease`](../api.md#post-pluginreleases): Publish a reviewed plugin release for every Namespace.
- [`validateInstallationSandboxNetworkPolicyCeiling`](../api.md#post-installationsandboxnetworkpolicyceilingvalidate): Validate proposed Installation network policy ceiling rules.
- [`unpublishInstallationPluginRelease`](../api.md#delete-pluginreleasesdigest): Unpublish an Installation plugin release.

### Namespaces

- [`listNamespaces`](../api.md#get-namespaces): List authorized Namespaces.
- [`listPluginReleases`](../api.md#get-namespacesnamespaceidpluginreleases): List plugin releases published in this Namespace.
- [`getNamespace`](../api.md#get-namespacesnamespaceid): Get an exact Installation-owned Namespace.
- [`getNamespaceAgentCapabilities`](../api.md#get-namespacesnamespaceidagentcapabilities): Report the Installation capabilities that Agent creation in this Namespace needs, for a caller who may create Agents there.
- [`getNamespaceAuditCapturePolicy`](../api.md#get-namespacesnamespaceidauditcapturepolicy): Get the effective Namespace audit capture policy.
- [`getNamespaceCallerPermissions`](../api.md#get-namespacesnamespaceidpermissions): Report advisory primary IAM permissions on a readable Namespace, not authorization for a later operation.
- [`getPluginReleaseDetails`](../api.md#get-namespacesnamespaceidpluginreleasesdetails): Read a published plugin’s artwork, skill instructions and MCP endpoints.
- [`createNamespace`](../api.md#post-namespaces): Create an Installation-owned Namespace.
- [`updateNamespaceAuditCapturePolicy`](../api.md#put-namespacesnamespaceidauditcapturepolicy): Narrow capture in a permitted Namespace.
- [`discoverPluginReleaseTools`](../api.md#post-namespacesnamespaceidpluginreleasestools): List public MCP tools at a published plugin endpoint without sending credentials.
- [`listPluginMarketplace`](../api.md#post-namespacesnamespaceidpluginreleasesmarketplace): List plugins in an uploaded archive or public GitHub repository.
- [`previewPluginRelease`](../api.md#post-namespacesnamespaceidpluginreleasespreview): Preview an upload, public GitHub plugin or remote MCP URL.
- [`publishPluginRelease`](../api.md#post-namespacesnamespaceidpluginreleases): Publish a reviewed plugin release in this Namespace.
- [`deleteNamespace`](../api.md#delete-namespacesnamespaceid): Begin or retry deletion of an empty Installation-owned Namespace.
- [`unpublishPluginRelease`](../api.md#delete-namespacesnamespaceidpluginreleasesdigest): Unpublish a Namespace plugin release.

### Agents

- [`listAgentAuditEvents`](../api.md#get-namespacesnamespaceidagentsagentidauditevents): List audit metadata for one Agent.
- [`listAgentAutomationRuns`](../api.md#get-namespacesnamespaceidagentsagentidautomationsautomationidruns): List native execution history for a cron automation.
- [`listAgentAutomations`](../api.md#get-namespacesnamespaceidagentsagentidautomations): List an Agent's native cron automations.
- [`listAgentRepositoryOptions`](../api.md#get-namespacesnamespaceidagentsagentidrepositoryoptions): List approved repository choices for updating one Agent.
- [`listAgents`](../api.md#get-namespacesnamespaceidagents): List authorized Agents in one exact Namespace.
- [`listAgentStandingApprovals`](../api.md#get-namespacesnamespaceidagentsagentidrepositoryapprovals): Read attributable repository approvals and removed generations for one Agent.
- [`listAgentStandingApprovalScopes`](../api.md#get-namespacesnamespaceidagentsagentidrepositoryapprovalscopes): Review resolved repository scope before explicitly approving it.
- [`listDeletedAgents`](../api.md#get-namespacesnamespaceiddeletedagents): Discover authorized deleted Agents from durable tombstones.
- [`listRepositoryOptions`](../api.md#get-namespacesnamespaceidagentsrepositoryoptions): List approved repository choices for Agent creation in one Namespace.
- [`discoverAgentConfigurations`](../api.md#get-namespacesnamespaceidagentsagentiddriverconfigurations): Discover authorized Agent Driver configuration contributions.
- [`getAgent`](../api.md#get-namespacesnamespaceidagentsagentid): Get an exact Namespace-owned Agent.
- [`getAgentAuditDeletion`](../api.md#get-namespacesnamespaceidagentsagentidauditdeletion): Read the status of a deleted Agent audit deletion request.
- [`getAgentAuditEventContent`](../api.md#get-namespacesnamespaceidagentsagentidauditeventsauditeventidcontentref): Read protected content for one exact Agent audit event.
- [`getAgentAuditEventMessage`](../api.md#get-namespacesnamespaceidagentsagentidauditeventsauditeventidmessage): Read the message or tool details linked to an Agent audit event.
- [`getAgentAutomation`](../api.md#get-namespacesnamespaceidagentsagentidautomationsautomationid): Get a native cron automation.
- [`getAgentCallerPermissions`](../api.md#get-namespacesnamespaceidagentsagentidpermissions): Report advisory primary IAM permissions on a readable Agent, not authorization for a later operation.
- [`getAgentConfigurationSchema`](../api.md#get-namespacesnamespaceidagentsconfigurationschema): Get the configuration JSON Schema and display hints of the pinned OpenClaw runtime, which describe Agent Configuration values.
- [`getAgentCredentialWithdrawal`](../api.md#get-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdrawal): Get the withdrawal state of a credential source for an Agent.
- [`getAgentHarnessStatus`](../api.md#get-namespacesnamespaceidagentsagentidharnessstatus): Read the Sandbox Driver's record of a running Agent's dedicated Harness Sandbox.
- [`getAgentProvisioning`](../api.md#get-namespacesnamespaceidagentsprovisionworkid): Get first-time provisioning status for one exact work item.
- [`getAgentRuntimeImages`](../api.md#get-namespacesnamespaceidagentsagentidruntimeimages): Read observed images and source commits for an Agent's active runtime.
- [`getAgentSandboxPolicy`](../api.md#get-namespacesnamespaceidagentsagentidsandboxpolicyfacet): Read one Agent sandbox policy and delegation ceiling.
- [`getAgentSandboxRecommendations`](../api.md#get-namespacesnamespaceidagentsagentidrevisionsrevisionidsandboxpolicyfacetrecommendations): Read policy suggestions for the requested Agent revision.
- [`getDeletedAgent`](../api.md#get-namespacesnamespaceiddeletedagentsagentid): Read one authorized deleted Agent tombstone.
- [`getGatewayImportPreview`](../api.md#get-namespacesnamespaceidagentsimportpreviewpreviewid): Read the original owner's unexpired verified Gateway import and private workspace inventory.
- [`getSavedAgentPluginPolicyCapabilities`](../api.md#get-namespacesnamespaceidagentsagentidpluginscapabilities): Read selected Plugin Driver policy capabilities for an active Agent with caller Agent read/update permission.
- [`recoverAgentFirstDeployment`](../api.md#get-namespacesnamespaceidagentsagentiddeployfirstkeyexpectedconfigurationidexpectedgeneration): Read an exact first-deployment receipt; null does not prove failure; requires Configuration read.
- [`resolveAgentNativeAdminReturn`](../api.md#get-nativeadminreturnagentkey): Resolve an authorized Agent from a copied native chat link.
- [`createAgent`](../api.md#post-namespacesnamespaceidagents): Create a Namespace-owned Agent.
- [`createAgentAutomation`](../api.md#post-namespacesnamespaceidagentsagentidautomations): Create a native cron automation for an Agent.
- [`createGatewayImportPreview`](../api.md#post-namespacesnamespaceidagentsimportpreview): Stream a gzip backup to protected Compute staging for owner review; create no Agent.
- [`provisionAgent`](../api.md#post-namespacesnamespaceidagentsprovision): Create a new Agent and queue first-time provisioning.
- [`TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing`](../api.md#patch-namespacesnamespaceidagentsagentidsandboxpolicyfacetediting): Temporarily enable or disable future policy edits for one Agent.
- [`updateAgent`](../api.md#patch-namespacesnamespaceidagentsagentid): Replace an exact Namespace-owned Agent's editable draft.
- [`updateAgentAutomation`](../api.md#patch-namespacesnamespaceidagentsagentidautomationsautomationid): Update a native cron automation.
- [`updateAgentSandboxPolicy`](../api.md#put-namespacesnamespaceidagentsagentidsandboxpolicyfacet): Replace an Agent's network policy additions.
- [`applyAgentSandboxPolicy`](../api.md#post-namespacesnamespaceidagentsagentidsandboxpolicyfacetapply): Queue policy application to the running Agent revision, optionally replacing saved additions.
- [`chatWithAgent`](../api.md#post-agentsagentidchat): Submit an Agent turn and receive native JSON or SSE.
- [`confirmAgentNativeAdmin`](../api.md#post-namespacesnamespaceidagentsagentidnativeadminconfirm): Confirm a native Agent browser challenge.
- [`deployAgent`](../api.md#post-namespacesnamespaceidagentsagentiddeploy): Save an Agent revision from the Agent's saved settings.
- [`deployAgentFirst`](../api.md#post-namespacesnamespaceidagentsagentiddeployfirst): Admit the first deployment of an exact reviewed Configuration; requires Configuration read.
- [`discoverAgentModels`](../api.md#post-namespacesnamespaceidagentsmodels): List models for Agent creation using a saved provider and Credential Source or a supplied credential.
- [`discoverAgentPluginDetails`](../api.md#post-namespacesnamespaceidagentspluginsdetails): Read plugin details using the selected Driver; managed MCP discovery requires operate access to the selected Source.
- [`discoverAgentPlugins`](../api.md#post-namespacesnamespaceidagentsplugins): List or search available plugins for Agent creation using the selected Driver; credential choices include only readable Sources.
- [`discoverSavedAgentPluginDetails`](../api.md#post-namespacesnamespaceidagentsagentidpluginsdetails): Read plugin details for an active Agent with Agent read/update access. Hosted discovery uses the Agent's bound credential. Managed MCP discovery requires caller Source operate access or a valid saved Plugin binding with the Agent's Source operate grant.
- [`discoverSavedAgentPlugins`](../api.md#post-namespacesnamespaceidagentsagentidplugins): List or search plugins for an active Agent; caller needs Agent read/update. Hosted discovery uses the Agent's bound Source with the corresponding caller and Agent operate grants.
- [`launchAgentNativeAdmin`](../api.md#post-namespacesnamespaceidagentsagentidnativeadminlaunch): Create a browser-bound native Agent launch.
- [`lookupChannelDirectory`](../api.md#post-namespacesnamespaceidchanneldirectorylookup): Search a channel directory using an authorized Credential Source.
- [`pollAgentDeviceAuthorization`](../api.md#post-namespacesnamespaceidagentsdeviceauthorizationssessionidpoll): Experimental: Complete device login without returning credential material.
- [`pollSavedAgentDeviceAuthorization`](../api.md#post-namespacesnamespaceidagentsagentiddeviceauthorizationssessionidpoll): Experimental: Complete device login without returning credential material.
- [`pushAgentCredentials`](../api.md#post-namespacesnamespaceidagentsagentidcredentialspush): Retry delivery for selected deployed Agent credential sources.
- [`removeAgentStandingApproval`](../api.md#post-namespacesnamespaceidagentsagentidrepositoryapprovalsapprovalidremove): Remove repository approval independently of configuration or runtime cleanup.
- [`requestAgentAuditDeletion`](../api.md#post-namespacesnamespaceidagentsagentidauditdeletion): Request deletion of retained audit records for one deleted Agent.
- [`retryAgentProvisioning`](../api.md#post-namespacesnamespaceidagentsprovisionworkidretry): Retry failed first-time provisioning for one exact work item.
- [`startAgentDeviceAuthorization`](../api.md#post-namespacesnamespaceidagentsdeviceauthorizations): Experimental: Start a private device login for Agent configuration.
- [`startSavedAgentDeviceAuthorization`](../api.md#post-namespacesnamespaceidagentsagentiddeviceauthorizations): Experimental: Start a private device login for Agent configuration.
- [`stopAgent`](../api.md#post-namespacesnamespaceidagentsagentidstop): Stop one Agent and keep its saved Agent revision and persistent state.
- [`validateAgentCreate`](../api.md#post-namespacesnamespaceidagentsvalidate): Check an unsaved Agent Configuration, plugin selections, initial workspace files and Harness authentication as Configuration and Agent create would, without saving anything.
- [`validateAgentSandboxPolicy`](../api.md#post-namespacesnamespaceidagentsagentidsandboxpolicyfacetvalidate): Preview Agent network policy admission without saving or applying.
- [`withdrawAgentCredentialSource`](../api.md#post-namespacesnamespaceidagentsagentidcredentialsourcescredentialsourceidwithdraw): Revoke one credential source from the selected Agent revision.
- [`getAgentNativeAdmin`](../api.md#get-namespacesnamespaceidagentsagentidnativeadmin): Resolve native admin UI launch availability for one Agent.
- [`cancelAgentDeviceAuthorization`](../api.md#delete-namespacesnamespaceidagentsdeviceauthorizationssessionid): Experimental: Discard a local device login without upstream revocation.
- [`cancelSavedAgentDeviceAuthorization`](../api.md#delete-namespacesnamespaceidagentsagentiddeviceauthorizationssessionid): Experimental: Discard a local device login without upstream revocation.
- [`deleteAgent`](../api.md#delete-namespacesnamespaceidagentsagentid): Begin or retry deletion of the requested Agent and its Agent revisions.
- [`deleteAgentAutomation`](../api.md#delete-namespacesnamespaceidagentsagentidautomationsautomationid): Delete a native cron automation.

### Agent deployments

- [`getAgentDeployment`](../api.md#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentid): Get the saved deployment status for an Agent revision.
- [`getAgentDeploymentRuntime`](../api.md#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntime): Read Pod status, restart counts, Events, and log sources for an Agent revision.
- [`getAgentDeploymentRuntimeLogs`](../api.md#get-namespacesnamespaceidagentsagentiddeploymentsdeploymentidruntimelogs): Read one page of redacted container output for an Agent revision.
- [`diagnoseAgentDeployment`](../api.md#post-namespacesnamespaceidagentsagentiddeploymentsdeploymentiddiagnostics): Check the current runtime for an Agent revision.

### Agent revisions

- [`listAgentRevisions`](../api.md#get-namespacesnamespaceidagentsagentidrevisions): List Agent revision summaries that you can read for the requested Agent, newest first.
- [`getAgentRevision`](../api.md#get-namespacesnamespaceidagentsagentidrevisionsrevisionid): Get an Agent revision that you can read.

### Agent runtime credentials

- [`getAgentRuntimeCredentials`](../api.md#get-namespacesnamespaceidagentsagentidruntimecredentials): Get metadata for one Agent's provisioned runtime credentials.
- [`provisionAgentRuntimeCredentials`](../api.md#post-namespacesnamespaceidagentsagentidruntimecredentials): Provision initial runtime credentials for one undeployed Agent.

### Agent workspace files

- [`getAgentWorkspaceFile`](../api.md#get-namespacesnamespaceidagentsagentidworkspacefilesname): Read an allowed workspace file from one active Agent.
- [`putAgentWorkspaceFile`](../api.md#put-namespacesnamespaceidagentsagentidworkspacefilesname): Create or replace an allowed workspace file for one active Agent.

### Configurations

- [`getConfiguration`](../api.md#get-namespacesnamespaceidconfigurationsconfigurationid): Get an exact Namespace-owned Configuration.
- [`createConfiguration`](../api.md#post-namespacesnamespaceidconfigurations): Create a native Namespace-owned Agent Configuration.
- [`updateConfiguration`](../api.md#patch-namespacesnamespaceidconfigurationsconfigurationid): Replace values and increment an exact Namespace-owned Configuration generation.
- [`deleteConfiguration`](../api.md#delete-namespacesnamespaceidconfigurationsconfigurationid): Delete an exact unreferenced Namespace-owned Configuration.

### IAM access bindings

- [`listIAMAccessBindings`](../api.md#get-namespacesnamespaceidiamaccessbindings): List Namespace IAM AccessBindings, optionally filtered by resource kind and ID.
- [`getIAMAccessBinding`](../api.md#get-namespacesnamespaceidiamaccessbindingsbindingid): Get an exact Namespace IAM AccessBinding.
- [`createIAMAccessBinding`](../api.md#post-namespacesnamespaceidiamaccessbindings): Create an immutable exact-resource Namespace IAM AccessBinding.
- [`deleteIAMAccessBinding`](../api.md#delete-namespacesnamespaceidiamaccessbindingsbindingid): Delete one exact Namespace IAM AccessBinding.

### IAM roles

- [`listIAMRoles`](../api.md#get-namespacesnamespaceidiamroles): List Namespace IAM Roles, optionally filtered by ID.
- [`getIAMRole`](../api.md#get-namespacesnamespaceidiamrolesroleid): Get an exact Namespace IAM Role.
- [`createIAMRole`](../api.md#post-namespacesnamespaceidiamroles): Create an immutable Namespace IAM Role.
- [`deleteIAMRole`](../api.md#delete-namespacesnamespaceidiamrolesroleid): Delete an unreferenced exact Namespace IAM Role.

### IAM service principals

- [`listIAMServicePrincipals`](../api.md#get-namespacesnamespaceidiamserviceprincipals): List the Namespace's non-Agent ServicePrincipals.
- [`getIAMServicePrincipal`](../api.md#get-namespacesnamespaceidiamserviceprincipalsserviceprincipalid): Get an exact Namespace ServicePrincipal.
- [`createIAMServicePrincipal`](../api.md#post-namespacesnamespaceidiamserviceprincipals): Create a Namespace ServicePrincipal with no grants for automation or CLI keys.

### Service accounts

- [`listServiceAccounts`](../api.md#get-namespacesnamespaceidserviceaccounts): List authorized Namespace-owned ServiceAccounts in one exact Namespace.
- [`getServiceAccount`](../api.md#get-namespacesnamespaceidserviceaccountsserviceaccountid): Get an exact Namespace-owned ServiceAccount.
- [`createServiceAccount`](../api.md#post-namespacesnamespaceidserviceaccounts): Create a native Namespace-owned ServiceAccount.
- [`deleteServiceAccount`](../api.md#delete-namespacesnamespaceidserviceaccountsserviceaccountid): Delete an exact unreferenced Namespace-owned ServiceAccount.

### Service account credentials

- [`createServiceAccountCredential`](../api.md#post-namespacesnamespaceidserviceaccountsserviceaccountidcredentials): Issue a managed credential for an exact Namespace-owned ServiceAccount.

### Backends

- [`listBackends`](../api.md#get-backends): List configured Backends (experimental).

### Connections

- [`listConnectionTemplates`](../api.md#get-connectiontemplates): List all Installation-wide and Namespace-scoped connection templates.
- [`listCredentialClients`](../api.md#get-credentialclients): List registered credential clients.
- [`listEligibleOAuthClients`](../api.md#get-namespacesnamespaceidconnectionsoauthclients): List OAuth clients eligible for a connection template in this Namespace.
- [`listGitHubAppInstallations`](../api.md#get-credentialclientscredentialclientidgithubappinstallations): Review GitHub installations for a registered App.
- [`listGitHubAppRepositories`](../api.md#get-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories): Review available repositories and saved access for a GitHub installation.
- [`listUsableConnectionTemplates`](../api.md#get-namespacesnamespaceidconnectiontemplates): List connection templates available in this Namespace.
- [`completeNamespaceConnection`](../api.md#get-oauthcallback): Complete a browser connection for the signed-in person who started it.
- [`completeNamespaceConnectionAtCallback`](../api.md#get-oauthcallbackcallbackid): Complete a browser connection for the signed-in person who started it.
- [`getConnectionTemplate`](../api.md#get-connectiontemplatesconnectiontemplateid): Get one connection template.
- [`createConnectionTemplate`](../api.md#post-connectiontemplates): Create an Installation-wide or Namespace-scoped connection template.
- [`createCredentialClient`](../api.md#post-credentialclients): Register an OAuth or GitHub App credential client.
- [`updateConnectionTemplate`](../api.md#patch-connectiontemplatesconnectiontemplateid): Rename a connection template or create a version with updated settings.
- [`updateGitHubAppInstallations`](../api.md#put-credentialclientscredentialclientidgithubappinstallations): Replace approved installations for a GitHub App Client.
- [`updateGitHubAppRepositories`](../api.md#put-credentialclientscredentialclientidgithubappinstallationsinstallationidrepositories): Edit Namespace grants for a Client or separately restrict repositories across Clients.
- [`discoverConnectionTemplate`](../api.md#post-connectiontemplatesdiscover): Read public MCP resource and authorization server metadata.
- [`previewGitHubApp`](../api.md#post-credentialclientsgithubapppreview): Verify a GitHub App and list installations before storing its key.
- [`rotateCredentialClient`](../api.md#post-credentialclientscredentialclientidrotate): Rotate credential client private material.
- [`startNamespaceConnection`](../api.md#post-namespacesnamespaceidconnections): Start consent for a reusable account in this Namespace.
- [`deleteConnectionTemplate`](../api.md#delete-connectiontemplatesconnectiontemplateid): Delete a connection template.
- [`deleteCredentialClient`](../api.md#delete-credentialclientscredentialclientid): Delete an unused credential client.

### Credential sources

- [`listCredentialSources`](../api.md#get-namespacesnamespaceidcredentialsources): List readable credential sources without revealing credential values.
- [`getCredentialSource`](../api.md#get-namespacesnamespaceidcredentialsourcescredentialsourceid): Get one readable credential source and its available status.
- [`createCredentialSource`](../api.md#post-namespacesnamespaceidcredentialsources): Register a TokenService credential source.
- [`updateCredentialSource`](../api.md#patch-namespacesnamespaceidcredentialsourcescredentialsourceid): Update a Source through its recorded owner.
- [`rotateCredentialSource`](../api.md#post-namespacesnamespaceidcredentialsourcescredentialsourceidrotate): Renew an OAuth, Google workload identity or GitHub App installation credential source.
- [`deleteCredentialSource`](../api.md#delete-namespacesnamespaceidcredentialsourcescredentialsourceid): Remove an unreferenced credential source.

### Presets

- [`listPresets`](../api.md#get-namespacesnamespaceidpresets): List readable Preset summaries in one Namespace.
- [`getPreset`](../api.md#get-namespacesnamespaceidpresetspresetid): Read one exact Namespace-owned Preset.
- [`createPreset`](../api.md#post-namespacesnamespaceidpresets): Create a reusable Namespace-owned Agent Preset.
- [`updatePreset`](../api.md#patch-namespacesnamespaceidpresetspresetid): Update a Preset without changing existing Agents.
- [`deletePreset`](../api.md#delete-namespacesnamespaceidpresetspresetid): Delete a Preset without changing existing Agents.
