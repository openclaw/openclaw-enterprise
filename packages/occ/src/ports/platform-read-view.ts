import type { AgentProvisioningReadRepository } from "./agent-provisioning.ts";
import type { AgentReadRepository, AgentRevisionReadRepository } from "./agent-reads.ts";
import type {
  SandboxPolicyReadRepository,
  WorkspaceLiveWriteReadRepository,
  WorkspaceSetupReadRepository,
} from "./agents.ts";
import type { AuthenticationStateReadRepository } from "./authentication-states.ts";
import type { ConfigurationReadRepository } from "./configurations.ts";
import type { ConnectionTemplateReadRepository } from "./connection-templates.ts";
import type { CredentialClientReadRepository } from "./credential-clients.ts";
import type { CredentialSourceReadRepository } from "./credential-sources.ts";
import type { InstallationReadRepository } from "./installations.ts";
import type { ModelProviderReadRepository } from "./model-providers.ts";
import type { NamespaceReadRepository } from "./namespaces.ts";
import type { PlatformOperationReadRepository } from "./platform-operations.ts";
import type { PluginReleaseReadRepository } from "./plugin-releases.ts";
import type { PresetReadRepository } from "./presets.ts";
import type { RepositorySessionReadRepository } from "./repository-sessions.ts";
import type { OAuthCredentialReadRepository } from "./oauth-credentials.ts";
import type { ServiceAccountReadRepository } from "./service-accounts.ts";
import type {
  AccessBinding,
  IAMPolicyReadRepository,
  ResourceKind,
  Role,
} from "@openclaw-enterprise/contracts";
import { deepFreeze } from "@openclaw-enterprise/utils";
import { bindRepository } from "./repository-factory.ts";
import type { RepositoryTransactionLifetime } from "./transaction.ts";

export interface BindingTarget {
  readonly resourceKind: ResourceKind;
  readonly resourceId: string;
}

// OCC can narrow a list at the store before presenting a read view to the IAM Driver.
export interface PlatformIAMPolicyReadRepository extends IAMPolicyReadRepository {
  listRoles(namespaceId: string, ids?: ReadonlySet<string>): Promise<readonly Readonly<Role>[]>;
  listAccessBindings(
    namespaceId: string,
    target?: BindingTarget,
  ): Promise<readonly Readonly<AccessBinding>[]>;
}

export interface PlatformReadView {
  readonly sandboxPolicies: SandboxPolicyReadRepository;
  readonly installations: InstallationReadRepository;
  readonly modelProviders: ModelProviderReadRepository;
  readonly namespaces: NamespaceReadRepository;
  readonly configurations: ConfigurationReadRepository;
  readonly connectionTemplates: ConnectionTemplateReadRepository;
  readonly credentialClients: CredentialClientReadRepository;
  readonly oauthCredentials: OAuthCredentialReadRepository;
  readonly presets: PresetReadRepository;
  readonly pluginReleases: PluginReleaseReadRepository;
  readonly authenticationStates: AuthenticationStateReadRepository;
  readonly credentialSources: CredentialSourceReadRepository;
  readonly serviceAccounts: ServiceAccountReadRepository;
  readonly agents: AgentReadRepository;
  readonly workspaceSetups: WorkspaceSetupReadRepository;
  readonly workspaceLiveWrites: WorkspaceLiveWriteReadRepository;
  readonly revisions: AgentRevisionReadRepository;
  readonly iamPolicy: PlatformIAMPolicyReadRepository;
  readonly repositorySessions: RepositorySessionReadRepository;
  readonly provisioning: AgentProvisioningReadRepository;
  readonly operations: PlatformOperationReadRepository;
}

export const platformReadMethods = deepFreeze({
  sandboxPolicies: ["find"],
  operations: [
    "list",
    "listUnsettledOperations",
    "findWork",
    "findWorkByKeys",
    "findWorkAttempt",
    "hasRepositoryExecutionRedeployRequired",
    "hasOutstandingCredentialWithdrawalWork",
  ],
  installations: [
    "findInstallation",
    "getInstallation",
    "getBootstrapActor",
    "getSandboxNetworkPolicyCeiling",
  ],
  modelProviders: ["findModelProvider", "listModelProviders"],
  namespaces: ["findNamespace", "listNamespaces", "findNamespaceRecord"],
  configurations: ["findConfiguration"],
  presets: ["findPreset", "listPresets", "listPresetSummaries"],
  pluginReleases: ["findPinned", "findPublished", "list", "listScope"],
  connectionTemplates: [
    "findConnectionTemplate",
    "listConnectionTemplates",
    "countNamespaceConnectionTemplates",
    "findOAuthConnectionTemplateVersion",
  ],
  credentialClients: ["githubPolicy", "list", "countNamespace", "find", "listCleanups"],
  oauthCredentials: ["findTokenCustody", "listDueAccessTokenSources", "listRevokingOAuthSources"],
  authenticationStates: ["findDevice"],
  credentialSources: [
    "repositoryTokenCopyCanWrite",
    "listInactiveRepositoryTokenCopies",
    "findRepositoryTokenCopy",
    "findCredentialSource",
    "listCredentialSources",
    "scanReadyTokenServiceSourceIds",
    "findCredentialWithdrawal",
    "listCredentialWithdrawals",
  ],
  serviceAccounts: [
    "findServiceAccount",
    "listServiceAccounts",
    "findServiceAccountByCredentialSource",
    "findServiceAccountBackendBinding",
  ],
  workspaceSetups: ["find"],
  workspaceLiveWrites: ["find"],
  agents: [
    "platformState",
    "findPredecessorReplacement",
    "findAgent",
    "listAgents",
    "hasAgentNamed",
    "findAgentForBrowsing",
    "listAgentsForBrowsing",
    "listAgentReferences",
  ],
  revisions: [
    "findFirstDeploymentReceipt",
    "findRevision",
    "listRevisions",
    "findRevisionForBrowsing",
    "listRevisionsForBrowsing",
    "staticReplacementTargets",
    "hasConflictingCredentialProxyRevision",
    "listRevisionMetadata",
    "pageRevisionSummaries",
  ],
  iamPolicy: [
    "listRoles",
    "getRole",
    "listAccessBindings",
    "getAccessBinding",
    "listRestrictionsTargeting",
    "listServicePrincipals",
    "getServicePrincipal",
    "listConfiguredPolicy",
  ],
  repositorySessions: [
    "findStandingExecution",
    "listStandingApprovals",
    "findStandingApproval",
    "findAttempt",
    "findBrokerReceipt",
    "findBrokerReceiptBySession",
    "listRevisionAttempts",
    "listNamespaceAttempts",
  ],
  provisioning: [
    "findByWorkId",
    "findWithWork",
    "hasPendingNamespaceProvisioning",
    "findByAgent",
    "findByConfiguration",
    "findByRequest",
  ],
} as const satisfies {
  [Name in keyof PlatformReadView]: readonly (keyof PlatformReadView[Name])[];
});

/** The explicit outward projection shares one transaction lifetime. */
export function createPlatformReadView(
  repositories: PlatformReadView,
  lifetime: RepositoryTransactionLifetime,
): PlatformReadView {
  const methods = platformReadMethods;
  const bind = <Repository extends object, Key extends keyof Repository>(
    repository: Repository,
    keys: readonly Key[],
  ) => bindRepository(repository, lifetime, keys);
  return Object.freeze({
    sandboxPolicies: bind(repositories.sandboxPolicies, methods.sandboxPolicies),
    operations: bind(repositories.operations, methods.operations),
    installations: bind(repositories.installations, methods.installations),
    modelProviders: bind(repositories.modelProviders, methods.modelProviders),
    namespaces: bind(repositories.namespaces, methods.namespaces),
    configurations: bind(repositories.configurations, methods.configurations),
    presets: bind(repositories.presets, methods.presets),
    pluginReleases: bind(repositories.pluginReleases, methods.pluginReleases),
    connectionTemplates: bind(repositories.connectionTemplates, methods.connectionTemplates),
    credentialClients: bind(repositories.credentialClients, methods.credentialClients),
    oauthCredentials: bind(repositories.oauthCredentials, methods.oauthCredentials),
    authenticationStates: bind(repositories.authenticationStates, methods.authenticationStates),
    credentialSources: bind(repositories.credentialSources, methods.credentialSources),
    serviceAccounts: bind(repositories.serviceAccounts, methods.serviceAccounts),
    workspaceSetups: bind(repositories.workspaceSetups, methods.workspaceSetups),
    workspaceLiveWrites: bind(repositories.workspaceLiveWrites, methods.workspaceLiveWrites),
    agents: Object.freeze({
      ...bind(repositories.agents, methods.agents),
      ...(typeof repositories.agents.hasDeletedAgent === "function"
        ? bind(repositories.agents, ["hasDeletedAgent"])
        : {}),
    }),
    revisions: bind(repositories.revisions, methods.revisions),
    iamPolicy: bind(repositories.iamPolicy, methods.iamPolicy),
    repositorySessions: bind(repositories.repositorySessions, methods.repositorySessions),
    provisioning: bind(repositories.provisioning, methods.provisioning),
  });
}
