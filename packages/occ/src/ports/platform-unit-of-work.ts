import type { AgentProvisioningRepository } from "./agent-provisioning.ts";
import type {
  AgentRepository,
  AgentRevisionRepository,
  SandboxPolicyRepository,
  WorkspaceSetupRepository,
} from "./agents.ts";
import type { AuthenticationStateRepository } from "./authentication-states.ts";
import type { ConfigurationRepository } from "./configurations.ts";
import type { ConnectionTemplateRepository } from "./connection-templates.ts";
import type { CredentialClientRepository } from "./credential-clients.ts";
import type { CredentialSourceRepository } from "./credential-sources.ts";
import type { InstallationRepository } from "./installations.ts";
import type { ModelProviderRepository } from "./model-providers.ts";
import type { NamespaceRepository } from "./namespaces.ts";
import type { PlatformOperationRepository } from "./platform-operations.ts";
import { platformReadMethods, type PlatformReadView } from "./platform-read-view.ts";
import type { PluginReleaseRepository } from "./plugin-releases.ts";
import type { PresetRepository } from "./presets.ts";
import type { RepositorySessionRepository } from "./repository-sessions.ts";
import type { OAuthCredentialRepository } from "./oauth-credentials.ts";
import type { ServiceAccountRepository } from "./service-accounts.ts";
import type {
  AuditEvent,
  IAMPolicyRepository,
  PreparedTokenCurrentProof,
} from "@openclaw-enterprise/contracts";
import { bindRepository } from "./repository-factory.ts";
import type { RepositoryTransactionLifetime } from "./transaction.ts";

export interface PlatformAuditRepository {
  append(event: AuditEvent): Promise<void>;
  list(): Promise<readonly Readonly<AuditEvent>[]>;
}

export interface PlatformUnitOfWork extends PlatformReadView {
  readonly preparedTokenProof: PreparedTokenCurrentProof;
  readonly sandboxPolicies: SandboxPolicyRepository;
  readonly installations: InstallationRepository;
  readonly modelProviders: ModelProviderRepository;
  readonly namespaces: NamespaceRepository;
  readonly configurations: ConfigurationRepository;
  readonly connectionTemplates: ConnectionTemplateRepository;
  readonly credentialClients: CredentialClientRepository;
  readonly oauthCredentials: OAuthCredentialRepository;
  readonly presets: PresetRepository;
  readonly pluginReleases: PluginReleaseRepository;
  readonly authenticationStates: AuthenticationStateRepository;
  readonly credentialSources: CredentialSourceRepository;
  readonly serviceAccounts: ServiceAccountRepository;
  readonly agents: AgentRepository;
  readonly workspaceSetups: WorkspaceSetupRepository;
  readonly revisions: AgentRevisionRepository;
  readonly iamPolicy: Omit<IAMPolicyRepository, "listRoles" | "listAccessBindings"> &
    PlatformReadView["iamPolicy"] & {
      /** Among the supplied IAM Groups, return the IDs whose roster SCIM still owns. */
      scimLinkedGroupIds(groupIds: readonly string[]): Promise<readonly string[]>;
    };
  readonly repositorySessions: RepositorySessionRepository;
  readonly provisioning: AgentProvisioningRepository;
  readonly audit: PlatformAuditRepository;
  readonly operations: PlatformOperationRepository;
}

/** The explicit outward projection shares one transaction lifetime. */
export function bindPlatformUnitOfWork(
  repositories: PlatformUnitOfWork,
  lifetime: RepositoryTransactionLifetime,
): PlatformUnitOfWork {
  return Object.freeze({
    preparedTokenProof: bindRepository(repositories.preparedTokenProof, lifetime, ["current"]),
    sandboxPolicies: bindRepository(repositories.sandboxPolicies, lifetime, [
      ...platformReadMethods.sandboxPolicies,
      "save",
    ]),
    installations: bindRepository(repositories.installations, lifetime, [
      ...platformReadMethods.installations,
      "saveAgentSystemPrompt",
      "holdSandboxNetworkPolicyCeiling",
      "saveSandboxNetworkPolicyCeiling",
      "createInstallation",
      "selectTokenServiceInstance",
      "holdPrincipalAccount",
      "holdAuthenticationSession",
      "holdIAMConfiguration",
      "consumeAgentInteractCheck",
      "holdCredentialProxyAdmission",
    ]),
    modelProviders: bindRepository(repositories.modelProviders, lifetime, [
      ...platformReadMethods.modelProviders,
      "createModelProvider",
      "lockModelProvider",
      "updateModelProvider",
    ]),
    namespaces: bindRepository(repositories.namespaces, lifetime, [
      ...platformReadMethods.namespaces,
      "createNamespace",
      "lockNamespace",
      "hasAgents",
      "hasConfigurations",
      "listConfigurationIds",
      "hasPresets",
      "hasServiceAccounts",
      "hasCredentialSources",
      "transitionNamespaceStatus",
      "noteParticipantsRan",
      "markNamespaceDeleted",
    ]),
    configurations: bindRepository(repositories.configurations, lifetime, [
      ...platformReadMethods.configurations,
      "createConfiguration",
      "lockConfiguration",
      "advanceConfigurationGeneration",
      "deleteConfiguration",
    ]),
    presets: bindRepository(repositories.presets, lifetime, [
      ...platformReadMethods.presets,
      "createPreset",
      "lockPreset",
      "updatePreset",
      "deletePreset",
    ]),
    pluginReleases: bindRepository(repositories.pluginReleases, lifetime, [
      ...platformReadMethods.pluginReleases,
      "publish",
      "unpublish",
      "purgeNamespace",
    ]),
    connectionTemplates: bindRepository(repositories.connectionTemplates, lifetime, [
      ...platformReadMethods.connectionTemplates,
      "lockConnectionTemplate",
      "createConnectionTemplate",
      "updateConnectionTemplate",
      "deleteConnectionTemplate",
    ]),
    credentialClients: bindRepository(repositories.credentialClients, lifetime, [
      ...platformReadMethods.credentialClients,
      "lockGitHubPolicy",
      "lockForGitHubReview",
      "advanceGitHubPolicy",
      "githubAssignments",
      "setGitHubInstallations",
      "setGitHubLimit",
      "setGitHubAssignments",
      "lock",
      "lockReservation",
      "publish",
      "failRegistration",
      "recordOrphan",
      "lockForCleanup",
      "deferCleanup",
      "claimNamespaceCleanups",
      "lockNamespaceCleanups",
      "create",
      "delete",
    ]),
    oauthCredentials: bindRepository(repositories.oauthCredentials, lifetime, [
      ...platformReadMethods.oauthCredentials,
      "bringForwardTokenRefresh",
      "createTokenCustody",
      "recordGrantedScopes",
      "recordTokenSchedule",
    ]),
    authenticationStates: bindRepository(repositories.authenticationStates, lifetime, [
      ...platformReadMethods.authenticationStates,
      "create",
      "replaceDevice",
      "consumeOAuth",
      "releaseOAuth",
      "expire",
    ]),
    credentialSources: bindRepository(repositories.credentialSources, lifetime, [
      ...platformReadMethods.credentialSources,
      "beginRepositoryTokenWrite",
      "settleRepositoryTokenWrite",
      "confirmRepositoryTokenCopy",
      "deferRepositoryTokenRetirement",
      "retireRepositoryTokenCopy",
      "requestOAuthRevocation",
      "confirmOAuthRevocation",
      "lockCredentialSource",
      "createCredentialSource",
      "listDueGitSources",
      "deferGitSourceCleanup",
      "markCredentialSourceDeleting",
      "markCredentialSourceReady",
      "updateCredentialSourceConfig",
      "deleteCredentialSource",
      "hasReferences",
      "findBlockingReference",
      "requestCredentialWithdrawal",
      "reassignCredentialWithdrawal",
      "recordCredentialWithdrawalAttempt",
      "markCredentialWithdrawalRevoked",
    ]),
    serviceAccounts: bindRepository(repositories.serviceAccounts, lifetime, [
      ...platformReadMethods.serviceAccounts,
      "createServiceAccount",
      "lockServiceAccount",
      "setCredentialSource",
      "deleteServiceAccount",
      "hasReferences",
      "findIssuedCredentialBinding",
    ]),
    workspaceSetups: bindRepository(repositories.workspaceSetups, lifetime, [
      ...platformReadMethods.workspaceSetups,
      "create",
      "complete",
      "delete",
    ]),
    agents: bindRepository(repositories.agents, lifetime, [
      ...platformReadMethods.agents,
      ...(typeof repositories.agents.hasDeletedAgent === "function"
        ? ["hasDeletedAgent" as const]
        : []),
      "savePlatformState",
      "recordPredecessorReplacement",
      "createAgent",
      "lockAgent",
      "updateConfiguration",
      "setSandboxPolicyEditing",
      "compareAndSetActiveRevision",
      "compareAndClearActiveRevision",
      "transitionAgentDesiredRuntimeState",
      "transitionAgentStatus",
    ]),
    revisions: bindRepository(repositories.revisions, lifetime, [
      ...platformReadMethods.revisions,
      "createRevision",
    ]),
    iamPolicy: bindRepository(repositories.iamPolicy, lifetime, [
      ...platformReadMethods.iamPolicy,
      "createRole",
      "deleteRole",
      "createAccessBinding",
      "deleteAccessBinding",
      "createServicePrincipal",
      "putConfiguredRole",
      "deleteConfiguredRole",
      "createConfiguredGroup",
      "deleteConfiguredGroup",
      "scimLinkedGroupIds",
      "createOCCBinding",
      "deleteConfiguredBinding",
    ]),
    repositorySessions: bindRepository(repositories.repositorySessions, lifetime, [
      ...platformReadMethods.repositorySessions,
      "recordStandingExecution",
      "approveStanding",
      "revokeStanding",
      "withdrawFinite",
      "createAttempt",
      "advanceAttempt",
      "lockAttempt",
      "createBrokerReceipt",
      "advanceBrokerReceipt",
      "fenceBrokerReceipt",
    ]),
    provisioning: bindRepository(repositories.provisioning, lifetime, [
      ...platformReadMethods.provisioning,
      "supportsDurableGatewayImportPreviews",
      "insertGatewayImportPreview",
      "consumeGatewayImportPreview",
      "create",
      "beginEffect",
      "checkpoint",
      "requireLiveGatewayJob",
      "importConfigurationEffect",
      "completeGatewayRestore",
      "recordFailure",
      "settleEffect",
      "cancel",
      "cancelByAgent",
      "settleAbandonedEffect",
      "retryByWorkId",
      "releaseConfiguration",
    ]),
    audit: bindRepository(repositories.audit, lifetime, ["append", "list"]),
    operations: bindRepository(repositories.operations, lifetime, [
      ...platformReadMethods.operations,
      "append",
      "retryFailedAgentDeletion",
      "retryFailedNamespaceDeletion",
      "expediteCredentialWithdrawalWork",
    ]),
  });
}
