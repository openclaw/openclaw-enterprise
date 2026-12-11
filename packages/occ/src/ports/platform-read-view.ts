import { bindRepository } from "./repository-factory.ts";
import type { RepositoryTransactionLifetime } from "./transaction.ts";
import type { PlatformReadView } from "../state/platform-state.ts";

/** The explicit outward projection shares one transaction lifetime. */
export function createPlatformReadView(
  repositories: PlatformReadView,
  lifetime: RepositoryTransactionLifetime,
): PlatformReadView {
  return Object.freeze({
    sandboxPolicies: bindRepository(repositories.sandboxPolicies, lifetime, ["find"]),
    operations: bindRepository(repositories.operations, lifetime, [
      "list",
      "findWork",
      "findWorkByKeys",
      "findWorkAttempt",
      "hasRepositoryExecutionRedeployRequired",
      "hasOutstandingCredentialWithdrawalWork",
    ]),
    installations: bindRepository(repositories.installations, lifetime, [
      "findInstallation",
      "getInstallation",
    ]),
    namespaces: bindRepository(repositories.namespaces, lifetime, [
      "findNamespace",
      "listNamespaces",
    ]),
    configurations: bindRepository(repositories.configurations, lifetime, ["findConfiguration"]),
    presets: bindRepository(repositories.presets, lifetime, [
      "findPreset",
      "listPresets",
      "listPresetSummaries",
    ]),
    connectionTemplates: bindRepository(repositories.connectionTemplates, lifetime, [
      "findConnectionTemplate",
      "listConnectionTemplates",
      "hasOtherConnectionIssuer",
      "countNamespaceConnectionTemplates",
      "findOAuthConnectionTemplateVersion",
      "listOAuthClientCleanups",
      "listOAuthClients",
      "countNamespaceOAuthClients",
      "findOAuthClient",
    ]),
    savedConnections: bindRepository(repositories.savedConnections, lifetime, [
      "findTokenCustody",
      "listDueConnectionTokens",
      "findSavedConnection",
      "listNamespaceConnections",
      "listRevokingConnections",
    ]),
    authenticationStates: bindRepository(repositories.authenticationStates, lifetime, [
      "findDevice",
    ]),
    secrets: bindRepository(repositories.secrets, lifetime, [
      "findSecret",
      "listSecrets",
      "listReferences",
    ]),
    credentialSources: bindRepository(repositories.credentialSources, lifetime, [
      "findEgressInstallation",
      "findRevisionEgressInstallation",
      "listCredentialPolicyReductions",
      "isEgressMaterialRejected",
      "findCredentialSource",
      "listCredentialSources",
      "findCredentialWithdrawal",
      "listCredentialWithdrawals",
    ]),
    serviceAccounts: bindRepository(repositories.serviceAccounts, lifetime, [
      "findServiceAccount",
      "listServiceAccounts",
      "findServiceAccountBackendBinding",
    ]),
    workspaceSetups: bindRepository(repositories.workspaceSetups, lifetime, ["find"]),
    agents: bindRepository(repositories.agents, lifetime, [
      "findPredecessorReplacement",
      "findAgent",
      "listAgents",
      "hasAgentNamed",
      "findAgentForBrowsing",
      "listAgentsForBrowsing",
      "listAgentReferences",
    ]),
    revisions: bindRepository(repositories.revisions, lifetime, [
      "findFirstDeploymentReceipt",
      "findRevision",
      "listRevisions",
      "findRevisionForBrowsing",
      "listRevisionsForBrowsing",
      "listRevisionMetadata",
      "pageRevisionSummaries",
    ]),
    iamPolicy: bindRepository(repositories.iamPolicy, lifetime, [
      "listRoles",
      "getRole",
      "listAccessBindings",
      "getAccessBinding",
      "listRestrictionsTargeting",
      "listServicePrincipals",
      "getServicePrincipal",
      "listConfiguredPolicy",
    ]),
    repositorySessions: bindRepository(repositories.repositorySessions, lifetime, [
      "findStandingExecution",
      "listStandingApprovals",
      "findStandingApproval",

      "findAttempt",
      "findBrokerReceipt",
      "findBrokerReceiptBySession",
      "listRevisionAttempts",
      "listNamespaceAttempts",
    ]),
    provisioning: bindRepository(repositories.provisioning, lifetime, [
      "findByWorkId",
      "findWithWork",
      "hasPendingNamespaceProvisioning",
      "findByAgent",
      "findByConfiguration",
      "findByRequest",
    ]),
    observer: bindRepository(repositories.observer, lifetime, [
      "findByWorkId",
      "findCaptureEvidence",
      "findWithWork",
      "findByRequest",
      "listRevisionInvocations",
    ]),
  });
}
