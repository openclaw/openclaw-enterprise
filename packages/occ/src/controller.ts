import type { BindingTarget } from "./ports/platform-read-view.ts";
import type { GitHubAssignment, RepositoryPicker } from "./live-repository-policy.ts";
import type { GitHubRepositoryUpdate } from "./github-administration.ts";
import type { CredentialSourceManagementMetadata } from "./credential-source-metadata.ts";
import { ScopeViolationError } from "./errors.ts";
import type { GitHubAppIntegration } from "./ports/github-app.ts";
import type {
  CreateConnectionTemplateInput,
  DiscoverAgentModelsBody,
  UpdateConnectionTemplateInput,
  GitHubAppInstallation,
  TokenServiceDriver,
  PluginReleaseDetailsQuery,
} from "@openclaw-enterprise/contracts";
import {
  createControllerComposition,
  type ControllerComposition,
  type ControllerOptions,
  type ReconciliationOperation,
} from "./controller-composition.ts";
import {
  type NamespaceLifecycleEvidence,
  type NamespaceLifecycleOptions,
} from "./namespace-lifecycle.ts";
import type {
  AgentCredentialPushAudit,
  AgentCredentialPushResult,
  PushAgentCredentialsInput,
} from "./agent-credential-retry.ts";
import { type CreateNamespaceInput } from "./namespace-operations.ts";
import type { PluginReleaseInput, PluginReleasePublication } from "./plugin-releases.ts";
import type { DiscoverMcp } from "./connection-administration.ts";
import type {
  CreateCredentialClientInput,
  RotateCredentialClientInput,
} from "./credential-client-administration.ts";
import type { ClientCleanupWarning } from "./credential-client-cleanup.ts";
import {
  type CompleteNamespaceConnectionInput,
  type PluginTemplateFilter,
  type StartNamespaceConnectionInput,
} from "./oauth-consent.ts";
import {
  type CreateIAMAccessBindingInput,
  type CreateIAMRoleInput,
} from "./iam-policy-operations.ts";

import {
  type InstallationRepositoryAdmission,
  type RemoveStandingApprovalInput,
} from "./repository-policy.ts";

import { type RotateCredentialSourceInput } from "./credential-source-operations.ts";

import { runtimeCredentialsInput } from "./agent-runtime-credentials.ts";
import type { InstalledDriver } from "./installed-driver.ts";
import {
  type CreatePresetInput,
  type DefaultPresetRefreshSkip,
  type SkippedDefaultPreset,
  type UpdatePresetInput,
} from "./preset-operations.ts";
import {
  type ConfigurationContext,
  type DriverConfigurationDescriptor,
  type ConfigurationResult,
} from "@openclaw-enterprise/contracts";
import type {
  SandboxPolicy,
  SandboxFacet,
  SandboxNetworkGrant,
  SandboxPolicyRecommendations,
} from "@openclaw-enterprise/contracts";

import type { RemovedAccessBinding } from "./iam-policy-cleanup.ts";
import {
  type RuntimeLogReadAdmission,
  type RuntimeLogReadRequest,
} from "./agent-runtime-observations.ts";
import type { McpToolReader, PluginCatalogInput, PluginDetailsInput } from "./plugin-discovery.ts";
import { type DeviceAuthorizationAudit } from "./device-authorization-flow.ts";
import type {
  Agent,
  AgentRead,
  AgentRevisionRead,
  AgentDeploymentDiagnostics,
  AgentRuntimeDescription,
  AgentHarnessStatusRead,
  AgentRevision,
  FirstDeploymentReceipt,
  AgentRuntimeCredentialsInput,
  AgentRuntimeCredentialStatus,
  AccessBinding,
  AgentChatCompletionsResolution,
  Configuration,
  OAuthCredentialSource,
  CredentialRefreshStatus,
  OAuthAccountRef,
  OAuthConnectionClient,
  OAuthClient,
  ConnectionTemplate,
  ModelProviderSettings,
  CredentialSourceReference,
  CredentialSourceMetadata,
  CredentialWithdrawalStatus,
  AuditEvent,
  Driver,
  DriverCapability,
  Installation,
  InstallationAuditCapturePolicy,
  InstallationCapabilities,
  InstallationDeploymentInventory,
  Namespace,
  NamespaceAuditCapturePolicy,
  NamespaceDeleteResult,
  NamespaceEnsureResult,
  OpenClawConfigurationDocument,
  Preset,
  PresetSummary,
  PluginCatalogEntry,
  PluginCatalogPage,
  PluginDriver,
  ChannelDirectoryResult,
  ChannelProviderDriver,
  ResourceRef,
  Role,
  ServiceAccount,
  ServicePrincipal,
  UpdateAuditMetadataRetention,
} from "@openclaw-enterprise/contracts";
import type { AuditContentSecret, SealedAuditContent } from "@openclaw-enterprise/audit";

import type { ClaimedWork } from "./controller-work.ts";
import { type AgentRevisionListPage, type ActiveAgentRevisionSelection } from "./agent-queries.ts";
import type {
  AuthorizedAgentDeployment,
  DeploymentAudit,
  DeployAgentInput,
  FirstDeploymentIntent,
} from "./deployment-authorization.ts";
import {
  type AgentConfigurationPreparation,
  type CreateAgentInput,
  type UpdateAgentInput,
  type ValidateAgentCreateInput,
} from "./agent-drafts.ts";
import { type DriverFor } from "./driver-registry.ts";
import type { LookupChannelDirectoryInput, ModelCatalogReader } from "./setup-discovery.ts";
import { type AgentCredentialSourceInput } from "./agent-credential-withdrawal.ts";
import { type HarnessResolver } from "./agent-harness-topology.ts";
import type { SandboxPolicyPreview } from "./sandbox-policy.ts";
import type { RuntimeLogPage, RuntimeLogQuery } from "./runtime-logs/index.ts";
import {
  type CreateManagedCredentialSourceInput,
  type ManagedCredentialSources,
  type UpdateManagedCredentialSourceInput,
} from "./managed-credential-sources.ts";

import type {
  AgentAuditMessageDisclosure,
  AuditDeliveryHealthView,
  AuditRetentionPolicyView,
  NamespaceAuditPolicyView,
  RetentionChangeReceipt,
} from "./agent-audit-reader.ts";
import type { CaptureItem } from "./audit-capture-observer.ts";
import type {
  AgentAuditDeletionJob,
  AgentAuditSelection,
  AuditPolicyRecord,
} from "./ports/agent-audit.ts";
import {
  type AuthorityFence,
  type AuthorizationSnapshot as DeployAgentAuthorization,
} from "./controller-authority.ts";

import type { ControllerTransactions } from "./controller-transactions.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { DeploymentStatusResult } from "./controller-work.ts";
import type { ProvisionGatewayImportInput } from "./gateway-import.ts";
import { type ProvisionAgentInput, type ProvisionAgentResult } from "./agent-provisioning.ts";

import {
  type AgentProvisioningWorkerOptions,
  type AgentProvisioningWorkerOutcome,
} from "./agent-provisioning-worker.ts";
import {
  type CreateConfigurationInput,
  type UpdateConfigurationInput,
} from "./configuration-operations.ts";
import {
  type CreateServiceAccountInput,
  type ServiceAccountDeletion,
} from "./service-account-operations.ts";

export class OpenClawController {
  /** @internal Bind the Installation's exact owner for fresh revision admission. */
  static forInstallation(
    installation: Installation,
    options: ControllerOptions,
    repositoryAdmission: InstallationRepositoryAdmission | undefined,
  ): OpenClawController {
    const controller = new OpenClawController(installation, options);
    controller.composition.bindInstallationRepository(repositoryAdmission);
    return controller;
  }

  readonly installation: Readonly<Installation>;

  private readonly composition: ControllerComposition;

  constructor(installation: Installation, options: ControllerOptions = {}) {
    this.composition = createControllerComposition(installation, options, this);
    this.installation = this.composition.installation;
  }

  registerDriver<T extends Driver | InstalledDriver>(driver: T): T {
    return this.composition.drivers.registerDriver(driver);
  }

  /** Install one trusted catalog per Harness family. */
  installPluginDrivers(drivers: readonly PluginDriver[]): void {
    this.composition.drivers.installPluginDrivers(drivers);
  }

  installPlatformDrivers(
    drivers: readonly import("@openclaw-enterprise/contracts").PlatformBinding[],
  ): void {
    this.composition.drivers.installPlatformDrivers(drivers);
  }

  /** Install the provider-to-Driver set that trusted composition also gives Compute. */
  installChannelDrivers(providers: readonly ChannelProviderDriver[]): void {
    this.composition.drivers.installChannelDrivers(providers);
  }

  /** Register one configured owner, then select its exact capability views. */
  installDriver(owner: InstalledDriver, select: readonly DriverCapability[]): void {
    const views = select.map((key) => owner.require(key));
    this.registerDriver(owner);
    for (const view of views) {
      this.selectDriver(view.capability, view.id);
    }
  }

  selectDriver<Capability extends DriverCapability>(
    selectedCapability: Capability,
    driverId: string,
  ): DriverFor<Capability> {
    return this.composition.drivers.selectDriver(selectedCapability, driverId);
  }

  selectedDriver<Capability extends DriverCapability>(
    selectedCapability: Capability,
  ): DriverFor<Capability> {
    return this.composition.drivers.selectedDriver(selectedCapability);
  }

  async validateBackendConfiguration(): Promise<void> {
    return this.composition.validateBackendConfiguration();
  }

  modelDeliveryForAgent() {
    return this.composition.installationCapabilityQueries.modelDeliveryForAgent();
  }

  async getInstallation(principalId: string): Promise<Readonly<Installation>> {
    return this.composition.installationCapabilityQueries.getInstallation(principalId);
  }

  /**
   * The capabilities Agent creation in a Namespace needs, for a caller who may create Agents
   * there but cannot read the Installation, such as a Default user (RFC-0026).
   */
  async getNamespaceAgentCapabilities(
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<InstallationCapabilities>> {
    return this.composition.installationCapabilityQueries.getNamespaceAgentCapabilities(
      principalId,
      namespaceId,
    );
  }

  async getInstallationDeploymentInventory(
    principalId: string,
  ): Promise<Readonly<InstallationDeploymentInventory>> {
    return this.composition.getInstallationDeploymentInventory(principalId);
  }

  async listNamespaces(principalId: string): Promise<readonly Readonly<Namespace>[]> {
    return this.composition.namespaces.listNamespaces(principalId);
  }

  async getNamespace(principalId: string, namespaceId: string): Promise<Readonly<Namespace>> {
    return this.composition.namespaces.getNamespace(principalId, namespaceId);
  }

  async listIAMRoles(
    principalId: string,
    namespaceId: string,
    ids?: readonly string[],
  ): Promise<readonly Readonly<Role>[]> {
    return this.composition.iamPolicy.listIAMRoles(principalId, namespaceId, ids);
  }

  async createIAMRole(principalId: string, input: CreateIAMRoleInput): Promise<Readonly<Role>> {
    return this.composition.iamPolicy.createIAMRole(principalId, input);
  }

  async getIAMRole(
    principalId: string,
    namespaceId: string,
    roleId: string,
  ): Promise<Readonly<Role>> {
    return this.composition.iamPolicy.getIAMRole(principalId, namespaceId, roleId);
  }

  // Returns the removed Role so the caller can audit what was deleted.
  async deleteIAMRole(
    principalId: string,
    namespaceId: string,
    roleId: string,
  ): Promise<Readonly<Role>> {
    return this.composition.iamPolicy.deleteIAMRole(principalId, namespaceId, roleId);
  }

  async listIAMAccessBindings(
    principalId: string,
    namespaceId: string,
    target?: BindingTarget,
  ): Promise<readonly Readonly<AccessBinding>[]> {
    return this.composition.iamPolicy.listIAMAccessBindings(principalId, namespaceId, target);
  }

  /**
   * Configured Group IDs that each account created through the API joins: none when the
   * selected IAM Driver does not hold configured policy in this State.
   */
  get defaultUserGroupIds(): readonly string[] {
    return this.composition.iamPolicy.defaultUserGroupIds();
  }

  /**
   * Whether an Agent deploy writes the Agent's operate grant on each source the deployer may
   * operate (RFC-0040). The Agent permission summary reports it so the console promises a
   * deploy-time grant only where the deploy writes one.
   */
  deployGrantsAgentSources(): boolean {
    return this.composition.iamPolicy.deployGrantsAgentSources();
  }

  async createIAMAccessBinding(
    principalId: string,
    input: CreateIAMAccessBindingInput,
  ): Promise<Readonly<AccessBinding>> {
    return this.composition.iamPolicy.createIAMAccessBinding(principalId, input);
  }

  async getIAMAccessBinding(
    principalId: string,
    namespaceId: string,
    bindingId: string,
  ): Promise<Readonly<AccessBinding>> {
    return this.composition.iamPolicy.getIAMAccessBinding(principalId, namespaceId, bindingId);
  }

  // Returns the removed AccessBinding so the caller can audit who lost access.
  async deleteIAMAccessBinding(
    principalId: string,
    namespaceId: string,
    bindingId: string,
  ): Promise<Readonly<AccessBinding>> {
    return this.composition.iamPolicy.deleteIAMAccessBinding(principalId, namespaceId, bindingId);
  }

  async listIAMServicePrincipals(
    principalId: string,
    namespaceId: string,
  ): Promise<readonly Readonly<ServicePrincipal>[]> {
    return this.composition.iamPolicy.listIAMServicePrincipals(principalId, namespaceId);
  }

  async getIAMServicePrincipal(
    principalId: string,
    namespaceId: string,
    servicePrincipalId: string,
  ): Promise<Readonly<ServicePrincipal>> {
    return this.composition.iamPolicy.getIAMServicePrincipal(
      principalId,
      namespaceId,
      servicePrincipalId,
    );
  }

  /**
   * Creates a non-Agent ServicePrincipal fixed to one Namespace. It holds no grant until an
   * AccessBinding names it, and its keys are issued through the service-key route.
   */
  async createIAMServicePrincipal(
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<ServicePrincipal>> {
    return this.composition.iamPolicy.createIAMServicePrincipal(principalId, namespaceId);
  }

  async listAgents(
    principalId: string,
    namespaceId: string,
  ): Promise<readonly Readonly<AgentRead>[]> {
    return this.composition.agentQueries.listAgents(principalId, namespaceId);
  }

  async listRepositoryOptions(
    principalId: string,
    namespaceId: string,
    agentId?: string,
    query?: Partial<GitHubAssignment>,
  ): Promise<RepositoryPicker> {
    return this.composition.repositoryPolicy.listRepositoryOptions(
      principalId,
      namespaceId,
      agentId,
      query,
    );
  }

  async getAgent(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<Agent>> {
    return this.composition.agentQueries.getAuthorizedAgent(
      principalId,
      namespaceId,
      agentId,
      "read",
    );
  }

  /** Resolve an opaque address before the caller authorizes the exact Agent operation. */
  async resolveAgentReference(
    matches: (agent: Pick<Agent, "id" | "namespaceId">) => boolean,
  ): Promise<Pick<Agent, "id" | "namespaceId"> | undefined> {
    return this.composition.agentQueries.resolveAgentReference(matches);
  }

  /** Resolve stored ownership and authorize before consulting the selected Compute Driver. */
  async resolveAgentChat(
    principalId: string,
    agentId: string,
    namespaceScope?: string,
  ): Promise<{
    readonly agent: Readonly<Agent>;
    readonly revision?: Readonly<AgentRevision>;
    readonly endpoint: AgentChatCompletionsResolution;
  }> {
    return this.composition.agentQueries.resolveAgentChat(principalId, agentId, namespaceScope);
  }

  async getAdministerableAgent(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<Agent>> {
    return this.composition.agentQueries.getAuthorizedAgent(
      principalId,
      namespaceId,
      agentId,
      "administer",
    );
  }

  /** Select the native browser authority for this exact Agent through the selected IAM Driver. */
  async getAgentBrowserAccess(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<{ readonly agent: Readonly<Agent>; readonly mode: "admin" | "chat" }> {
    return this.composition.agentQueries.getAuthorizedAgent(
      principalId,
      namespaceId,
      agentId,
      "browser",
    );
  }

  async getBrowserAccessibleActiveAgentRevision(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<ActiveAgentRevisionSelection & { readonly mode: "admin" | "chat" }> {
    return this.composition.agentQueries.getAuthorizedActiveAgentRevision(
      principalId,
      namespaceId,
      agentId,
      "browser",
    );
  }

  async getAgentForBrowsing(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<AgentRead>> {
    return this.composition.agentQueries.getAgentForBrowsing(principalId, namespaceId, agentId);
  }

  async listAgentAuditEvents(
    principalId: string,
    namespaceId: string,
    agentId: string,
    selection: AgentAuditSelection,
    holdSession: AuthorityFence,
    disclosure: (count: number, decision: DeployAgentAuthorization) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.listAgentAuditEvents(
      principalId,
      namespaceId,
      agentId,
      selection,
      holdSession,
      disclosure,
    );
  }

  getDeletedAgent(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
  ) {
    return this.composition.agentAuditReader.getDeletedAgent(
      principalId,
      namespaceId,
      agentId,
      holdSession,
    );
  }

  listDeletedAgents(
    principalId: string,
    namespaceId: string,
    limit: number,
    after: import("./ports/agent-audit.ts").DeletedAgentPosition | undefined,
    holdSession: AuthorityFence,
  ) {
    return this.composition.agentAuditReader.listDeletedAgents(
      principalId,
      namespaceId,
      limit,
      after,
      holdSession,
    );
  }

  agentAuditDeletion(
    principalId: string,
    namespaceId: string,
    agentId: string,
    holdSession: AuthorityFence,
    request: boolean,
    observation?: (decision: DeployAgentAuthorization, job: AgentAuditDeletionJob) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.agentAuditDeletion(
      principalId,
      namespaceId,
      agentId,
      holdSession,
      request,
      observation,
    );
  }

  installationAuditDeliveryHealth(
    principalId: string,
    holdSession: AuthorityFence,
    observation?: (
      decision: DeployAgentAuthorization,
      target: ResourceRef,
      result: AuditDeliveryHealthView,
    ) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.installationAuditDeliveryHealth(
      principalId,
      holdSession,
      observation,
    );
  }
  installationAuditStorageStatus(principalId: string, holdSession: AuthorityFence) {
    return this.composition.agentAuditReader.installationAuditStorageStatus(
      principalId,
      holdSession,
    );
  }

  installationAuditRetentionPolicy(
    principalId: string,
    holdSession: AuthorityFence,
    observation?: (
      decision: DeployAgentAuthorization,
      target: ResourceRef,
      result: AuditRetentionPolicyView,
    ) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.installationAuditRetentionPolicy(
      principalId,
      holdSession,
      observation,
    );
  }

  updateInstallationAuditRetentionPolicy(
    principalId: string,
    holdSession: AuthorityFence,
    update: UpdateAuditMetadataRetention,
    receipt: RetentionChangeReceipt,
  ) {
    return this.composition.agentAuditReader.updateInstallationAuditRetentionPolicy(
      principalId,
      holdSession,
      update,
      receipt,
    );
  }

  installationCapturePolicy(
    principalId: string,
    holdSession: AuthorityFence,
    policy?: InstallationAuditCapturePolicy,
    observation?: (
      decision: DeployAgentAuthorization,
      target: ResourceRef,
      saved: AuditPolicyRecord<InstallationAuditCapturePolicy>,
    ) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.installationCapturePolicy(
      principalId,
      holdSession,
      policy,
      observation,
    );
  }

  namespaceCapturePolicy(
    principalId: string,
    namespaceId: string,
    holdSession: AuthorityFence,
    policy?: NamespaceAuditCapturePolicy,
    observation?: (
      decision: DeployAgentAuthorization,
      target: ResourceRef,
      saved: NamespaceAuditPolicyView,
    ) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.namespaceCapturePolicy(
      principalId,
      namespaceId,
      holdSession,
      policy,
      observation,
    );
  }

  observeAgentAuditContent(
    event: AuditEvent,
    items: readonly CaptureItem[],
    secret: AuditContentSecret,
  ): boolean {
    return this.composition.agentAuditReader.observeContent(event, items, secret);
  }
  prewarmAgentAuditCapturePolicy(): Promise<void> {
    return this.composition.agentAuditReader.prewarm();
  }
  stopAgentAuditCapturePolicyRefresh(): void {
    this.composition.agentAuditReader.stopRefresh();
  }
  agentAuditCaptureMaximum(namespaceId: string): number | undefined {
    return this.composition.agentAuditReader.captureMaximum(namespaceId);
  }

  async readAgentAuditContent<T>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    ref: string,
    holdSession: AuthorityFence,
    open: (payload: SealedAuditContent) => T,
    disclosure: (decision: DeployAgentAuthorization) => AuditEvent,
  ) {
    return this.composition.agentAuditReader.readAgentAuditContent(
      principalId,
      namespaceId,
      agentId,
      auditEventId,
      ref,
      holdSession,
      open,
      disclosure,
    );
  }

  async selectAgentAuditMessage(
    principalId: string,
    namespaceId: string,
    agentId: string,
    auditEventId: string,
    holdSession: AuthorityFence,
    disclosure?: AgentAuditMessageDisclosure,
  ) {
    return this.composition.agentAuditReader.selectAgentAuditMessage(
      principalId,
      namespaceId,
      agentId,
      auditEventId,
      holdSession,
      disclosure,
    );
  }

  async getAgentRuntimeImages(principalId: string, namespaceId: string, agentId: string) {
    return this.composition.runtimeObservations.getAgentRuntimeImages(
      principalId,
      namespaceId,
      agentId,
    );
  }

  async getAgentHarnessStatus(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<AgentHarnessStatusRead>> {
    return this.composition.runtimeObservations.getAgentHarnessStatus(
      principalId,
      namespaceId,
      agentId,
    );
  }

  async getAgentRuntimeCredentialStatus(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<AgentRuntimeCredentialStatus>> {
    return this.composition.runtimeCredentials.getAgentRuntimeCredentialStatus(
      principalId,
      namespaceId,
      agentId,
    );
  }

  async provisionAgentRuntimeCredentials(
    principalId: string,
    namespaceId: string,
    agentId: string,
    input: AgentRuntimeCredentialsInput,
  ): Promise<Readonly<AgentRuntimeCredentialStatus>> {
    return this.composition.runtimeCredentials.provisionAgentRuntimeCredentials(
      principalId,
      namespaceId,
      agentId,
      runtimeCredentialsInput(input),
    );
  }

  createGatewayImportPreview(
    actorId: string,
    namespaceId: string,
    metadata: import("@openclaw-enterprise/contracts").GatewayImportTarget,
    prepareArchive: () => (active: AbortSignal) => AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    audit: (previewId: string) => AuditEvent,
    declaredBytes?: number,
    transportLimit?: number,
  ) {
    return this.composition.provisioningRequests.createGatewayImportPreview(
      actorId,
      namespaceId,
      metadata,
      prepareArchive,
      signal,
      audit,
      declaredBytes,
      transportLimit,
    );
  }

  getGatewayImportPreview(
    actorId: string,
    namespaceId: string,
    previewId: string,
    signal: AbortSignal,
  ) {
    return this.composition.provisioningRequests.getGatewayImportPreview(
      actorId,
      namespaceId,
      previewId,
      signal,
    );
  }

  async provisionAgent(
    principalId: string,
    input: ProvisionAgentInput | ProvisionGatewayImportInput,
    auditEvent?: (result: Readonly<ProvisionAgentResult>) => AuditEvent,
    configurationPreparation?: {
      readonly key: string;
      readonly prepare: (
        agent: Pick<Agent, "id" | "namespaceId">,
        values: Readonly<OpenClawConfigurationDocument>,
      ) => Readonly<OpenClawConfigurationDocument>;
    },
  ): Promise<Readonly<ProvisionAgentResult>> {
    return this.composition.provisioningRequests.provisionAgent(
      principalId,
      input,
      auditEvent,
      configurationPreparation,
    );
  }

  async getAgentProvisioning(
    principalId: string,
    namespaceId: string,
    workId: string,
  ): Promise<Readonly<ProvisionAgentResult>> {
    return this.composition.provisioningRequests.getAgentProvisioning(
      principalId,
      namespaceId,
      workId,
    );
  }

  async retryAgentProvisioning(
    principalId: string,
    namespaceId: string,
    workId: string,
  ): Promise<Readonly<ProvisionAgentResult>> {
    return this.composition.provisioningRequests.retryAgentProvisioning(
      principalId,
      namespaceId,
      workId,
    );
  }

  async processAgentProvisioning(
    claim: ClaimedWork,
    resolveHarness: HarnessResolver,
    options: AgentProvisioningWorkerOptions = {},
  ): Promise<Readonly<AgentProvisioningWorkerOutcome>> {
    return this.composition.provisioningWorker.processAgentProvisioning(
      claim,
      resolveHarness,
      options,
    );
  }

  async diagnoseAgentDeployment(
    principalId: string,
    namespaceId: string,
    agentId: string,
    deploymentId: string,
  ): Promise<Readonly<AgentDeploymentDiagnostics>> {
    return this.composition.runtimeObservations.diagnoseAgentDeployment(
      principalId,
      namespaceId,
      agentId,
      deploymentId,
    );
  }

  async describeAgentRuntime(
    principalId: string,
    namespaceId: string,
    agentId: string,
    deploymentId: string,
    signal?: AbortSignal,
    admitRead: RuntimeLogReadAdmission = (read) => read(),
  ): Promise<Readonly<AgentRuntimeDescription>> {
    return this.composition.runtimeObservations.describeAgentRuntime(
      principalId,
      namespaceId,
      agentId,
      deploymentId,
      signal,
      admitRead,
    );
  }

  async readAgentRuntimeLogs(
    principalId: string,
    namespaceId: string,
    agentId: string,
    deploymentId: string,
    query: RuntimeLogQuery,
    requested: RuntimeLogReadRequest,
  ): Promise<Readonly<RuntimeLogPage>> {
    return this.composition.runtimeObservations.readAgentRuntimeLogs(
      principalId,
      namespaceId,
      agentId,
      deploymentId,
      query,
      requested,
    );
  }

  async getServiceAccount(
    principalId: string,
    namespaceId: string,
    serviceAccountId: string,
  ): Promise<Readonly<ServiceAccount>> {
    return this.composition.serviceAccountOperations.getServiceAccount(
      principalId,
      namespaceId,
      serviceAccountId,
    );
  }

  async listUsableConnectionTemplates(
    principalId: string,
    namespaceId: string,
    slot?: PluginTemplateFilter,
  ): Promise<readonly Readonly<ConnectionTemplate>[]> {
    return this.composition.credentials.oauthConsent.listUsableConnectionTemplates(
      principalId,
      namespaceId,
      slot,
    );
  }

  async listEligibleOAuthClients(
    principalId: string,
    namespaceId: string,
    connectionTemplateId: string,
  ) {
    return this.composition.credentials.oauthConsent.listEligibleOAuthClients(
      principalId,
      namespaceId,
      connectionTemplateId,
    );
  }

  async startNamespaceConnection(
    principalId: string,
    input: StartNamespaceConnectionInput,
    audit?: () => AuditEvent,
  ): Promise<{ readonly authorizationUrl: string; readonly expiresAt: string }> {
    return this.composition.credentials.oauthConsent.startNamespaceConnection(
      principalId,
      input,
      audit,
    );
  }
  async expireAuthenticationStates(limit: number): Promise<void> {
    return this.composition.credentials.oauthConsent.expireAuthenticationStates(limit);
  }
  async completeNamespaceConnection(
    principalId: string,
    input: CompleteNamespaceConnectionInput,
    audit?: (source: Readonly<OAuthCredentialSource>) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ): Promise<Readonly<OAuthCredentialSource>> {
    return this.composition.credentials.oauthConsent.completeNamespaceConnection(
      principalId,
      input,
      audit,
      holdSession,
    );
  }
  async finishConnectionRevocation(
    namespaceId: string,
    sourceId: string,
  ): ReturnType<ManagedCredentialSources["finishOAuthRevocation"]> {
    return this.composition.credentials.managedCredentialSources.finishOAuthRevocation(
      namespaceId,
      sourceId,
    );
  }
  async resolveConnectionClient(
    reference: OAuthAccountRef,
    registrationSource?: Readonly<OAuthCredentialSource>,
  ): Promise<OAuthConnectionClient> {
    return this.composition.credentials.oauthConsent.resolveConnectionClient(
      reference,
      registrationSource,
    );
  }
  async refreshTokenServiceSource(
    namespaceId: string,
    sourceId: string,
  ): Promise<CredentialRefreshStatus> {
    const source = await this.composition.transactions.read((state) =>
      state.credentialSources.findCredentialSource(namespaceId, sourceId),
    );
    if (source === undefined || source.type === "static") {
      throw new ScopeViolationError("The renewable Source is unavailable.");
    }
    const driver = this.composition.credentials.managedCredentialSources.ownedTokenServiceDriver(
      source.tokenServiceInstanceId,
    );
    const signal = AbortSignal.timeout(30_000);
    const operation = await driver.forceRefresh(
      {
        sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
        tokenServiceInstanceId: source.tokenServiceInstanceId,
      },
      signal,
    );
    return driver.getRefreshStatus(operation, signal);
  }

  async listModelProviders(principalId: string, namespaceId?: string) {
    return this.composition.modelProviders.listModelProviders(principalId, namespaceId);
  }

  async getModelProvider(principalId: string, id: string) {
    return this.composition.modelProviders.getModelProvider(principalId, id);
  }

  async saveModelProvider(
    principalId: string,
    previous: { id: string; expectedSettingsFingerprint: string } | undefined,
    input: ModelProviderSettings,
    audit: (id: string) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.modelProviders.saveModelProvider(
      principalId,
      previous,
      input,
      audit,
      holdSession,
    );
  }

  async listConnectionTemplates(
    principalId: string,
  ): Promise<readonly Readonly<ConnectionTemplate>[]> {
    return this.composition.credentials.connectionAdministration.listConnectionTemplates(
      principalId,
    );
  }

  async getConnectionTemplate(
    principalId: string,
    templateId: string,
  ): Promise<Readonly<ConnectionTemplate>> {
    return this.composition.credentials.connectionAdministration.getConnectionTemplate(
      principalId,
      templateId,
    );
  }

  async discoverConnectionTemplate(
    principalId: string,
    input: { serverUrl: string; issuer?: string },
    discover: DiscoverMcp,
  ) {
    return this.composition.credentials.connectionAdministration.discoverConnectionTemplate(
      principalId,
      input,
      discover,
    );
  }

  async createConnectionTemplate(
    principalId: string,
    input: CreateConnectionTemplateInput,
    discover: DiscoverMcp,
    audit?: (id: string) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ): Promise<Readonly<ConnectionTemplate>> {
    return this.composition.credentials.connectionAdministration.createConnectionTemplate(
      principalId,
      input,
      discover,
      audit,
      holdSession,
    );
  }

  async updateConnectionTemplate(
    principalId: string,
    id: string,
    input: UpdateConnectionTemplateInput,
    discover: DiscoverMcp,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.connectionAdministration.updateConnectionTemplate(
      principalId,
      id,
      input,
      discover,
      audit,
      holdSession,
    );
  }

  async deleteConnectionTemplate(
    principalId: string,
    id: string,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.connectionAdministration.deleteConnectionTemplate(
      principalId,
      id,
      audit,
      holdSession,
    );
  }

  bindGitHubApp(owner: TokenServiceDriver, integration: GitHubAppIntegration) {
    this.composition.credentials.managedCredentialSources.bindGitHubApp(owner, integration);
  }

  /** Worker activation must check the candidate and caller after acquiring the Client lock. */
  verifyGitHubMembership(
    clientId: string,
    installationId: string,
    signal: AbortSignal,
    actorId: string,
    beforeRead: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.managedCredentialSources.verifyGitHubMembership(
      clientId,
      installationId,
      signal,
      actorId,
      beforeRead,
    );
  }

  async listCredentialClients(principalId: string) {
    const clients =
      await this.composition.credentials.credentialClientAdministration.listCredentialClients(
        principalId,
      );
    const driver = this.composition.drivers.hasSelection("token_service")
      ? this.selectedDriver("token_service")
      : undefined;
    return {
      clients,
      ...this.composition.credentials.managedCredentialSources.githubOptions(),
      githubAppScopes: driver?.clientScopes["github-app"],
    };
  }

  previewGitHubApp(
    actor: string,
    input: { appId: string; privateKey: string; namespaceId?: string },
    hold?: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.previewGitHubApp(
      actor,
      input,
      hold,
    );
  }
  listGitHubAppInstallations(
    actor: string,
    id: string,
    savedOnly: boolean,
    hold?: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.listGitHubAppInstallations(
      actor,
      id,
      savedOnly,
      hold,
    );
  }
  updateGitHubAppInstallations(
    actor: string,
    id: string,
    input: { version: string; installations: readonly GitHubAppInstallation[] },
    audit: AuditEvent,
    hold?: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.updateGitHubAppInstallations(
      actor,
      id,
      input,
      audit,
      hold,
    );
  }
  listGitHubAppRepositories(
    actor: string,
    id: string,
    installationId: string,
    savedOnly: boolean,
    hold?: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.listGitHubAppRepositories(
      actor,
      id,
      installationId,
      savedOnly,
      hold,
    );
  }
  updateGitHubAppRepositories(
    actor: string,
    id: string,
    installationId: string,
    input: GitHubRepositoryUpdate,
    audit: AuditEvent,
    hold?: (state: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.updateGitHubAppRepositories(
      actor,
      id,
      installationId,
      input,
      audit,
      hold,
    );
  }

  async createCredentialClient(
    principalId: string,
    input: CreateCredentialClientInput,
    audit?: (id: string) => AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.createCredentialClient(
      principalId,
      input,
      audit,
      holdSession,
    );
  }

  async rotateCredentialClient(
    principalId: string,
    id: string,
    input: RotateCredentialClientInput,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.rotateCredentialClient(
      principalId,
      id,
      input,
      audit,
      holdSession,
    );
  }

  async deleteCredentialClient(
    principalId: string,
    id: string,
    audit?: AuditEvent,
    holdSession?: (unit: PlatformUnitOfWork) => Promise<void>,
  ) {
    return this.composition.credentials.credentialClientAdministration.deleteCredentialClient(
      principalId,
      id,
      audit,
      holdSession,
    );
  }

  async cleanupDeploymentSources(): Promise<void> {
    return this.composition.credentials.managedCredentialSources.cleanupDeploymentSources();
  }

  async cleanupCredentialClients(): Promise<readonly ClientCleanupWarning[]> {
    return this.composition.credentials.credentialClientAdministration.cleanupCredentialClients();
  }

  /** Trusted, server-side OAuth operations resolve the current value at each use. */
  async withOAuthClientSecret<T>(
    client: Readonly<OAuthClient>,
    use: (secret: string | undefined) => Promise<T>,
  ): Promise<T> {
    return this.composition.credentials.credentialClientAdministration.withOAuthClientSecret(
      client,
      use,
    );
  }

  async listServiceAccounts(
    principalId: string,
    namespaceId: string,
  ): Promise<readonly Readonly<ServiceAccount>[]> {
    return this.composition.serviceAccountOperations.listServiceAccounts(principalId, namespaceId);
  }

  /**
   * One page of the Agent's revisions the principal may read, newest first, as summaries: a
   * list never decodes a saved snapshot (finding 1323). The page holds up to `limit` readable
   * revisions numbered below `before`; unreadable ones are skipped. `nextBefore` names the
   * page's last revision, and only when an older revision was found readable when checked.
   */
  async listRevisions(
    principalId: string,
    namespaceId: string,
    agentId: string,
    page: { readonly before?: number; readonly limit: number } = { limit: 50 },
  ): Promise<Readonly<AgentRevisionListPage>> {
    return this.composition.agentQueries.listRevisions(principalId, namespaceId, agentId, page);
  }

  async getRevision(
    principalId: string,
    namespaceId: string,
    agentId: string,
    revisionId: string,
  ): Promise<Readonly<AgentRevision>> {
    return this.composition.agentQueries.getRevision(principalId, namespaceId, agentId, revisionId);
  }

  async getRevisionForBrowsing(
    principalId: string,
    namespaceId: string,
    agentId: string,
    revisionId: string,
  ): Promise<Readonly<AgentRevisionRead>> {
    return this.composition.agentQueries.getRevisionForBrowsing(
      principalId,
      namespaceId,
      agentId,
      revisionId,
    );
  }

  async getDeploymentStatus(
    principalId: string,
    namespaceId: string,
    agentId: string,
    deploymentId: string,
  ): Promise<DeploymentStatusResult> {
    return this.composition.agentQueries.getDeploymentStatus(
      principalId,
      namespaceId,
      agentId,
      deploymentId,
    );
  }

  async getReadableActiveAgentRevision(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<ActiveAgentRevisionSelection> {
    return this.composition.agentQueries.getAuthorizedActiveAgentRevision(
      principalId,
      namespaceId,
      agentId,
      "read",
    );
  }

  async getOperableActiveAgentRevision(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<ActiveAgentRevisionSelection> {
    return this.composition.agentQueries.getAuthorizedActiveAgentRevision(
      principalId,
      namespaceId,
      agentId,
      "operate",
    );
  }

  async getAdministerableActiveAgentRevision(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<ActiveAgentRevisionSelection> {
    return this.composition.agentQueries.getAuthorizedActiveAgentRevision(
      principalId,
      namespaceId,
      agentId,
      "administer",
    );
  }

  async createNamespace(
    principalId: string,
    input: CreateNamespaceInput,
  ): Promise<Readonly<Namespace>> {
    return this.composition.namespaces.createNamespace(principalId, input);
  }

  /**
   * Runs `work` with a fence that each transaction writing durable authority applies first: the
   * HTTP layer holds the caller's session through COMMIT, as Namespace policy writes do, so a
   * sign-out or account disable cannot commit in between (#2311).
   */
  withAuthorityFence<T>(fence: AuthorityFence, work: () => Promise<T>): Promise<T> {
    return this.composition.withAuthorityFence(fence, work);
  }

  /** Attach the server-generated HTTP request ID to any work this operation queues. */
  withRequestAuditId<T>(requestId: string, work: () => Promise<T>): Promise<T> {
    return this.composition.withRequestAuditId(requestId, work);
  }

  /**
   * Makes the configured Roles, Groups, and Group bindings in IAM policy match the `iam`
   * configuration. The composition calls it at startup, and Installation bootstrap calls it once
   * the Installation exists. It holds the IAM configuration lock exclusively, so a write of
   * durable authority commits wholly before or after it. Owner bindings, deploy-time grants, and
   * Group memberships stay when the configuration changes.
   */
  async applyIAMConfiguration(): Promise<void> {
    return this.composition.iamPolicy.applyIAMConfiguration();
  }

  /** Activate pending directory grants in the transaction that creates the Group. */
  async bindScimGroup(unit: PlatformUnitOfWork, groupId: string): Promise<void> {
    return this.composition.iamPolicy.bindScimGroup(unit, groupId);
  }

  /** Apply trusted Installation defaults to ready and provisioning Namespaces. */
  async initializeDefaultPresets(
    principalId: string,
    options: { readonly skipRefusedRefresh?: DefaultPresetRefreshSkip } = {},
  ): Promise<readonly SkippedDefaultPreset[]> {
    return this.composition.presets.initializeDefaultPresets(principalId, options);
  }

  async createPreset(principalId: string, input: CreatePresetInput): Promise<Readonly<Preset>> {
    return this.composition.presets.createPreset(principalId, input);
  }

  async listPresets(
    principalId: string,
    namespaceId: string,
  ): Promise<readonly Readonly<PresetSummary>[]> {
    return this.composition.presets.listPresets(principalId, namespaceId);
  }

  async getPreset(
    principalId: string,
    namespaceId: string,
    presetId: string,
  ): Promise<Readonly<Preset>> {
    return this.composition.presets.getPreset(principalId, namespaceId, presetId);
  }

  /** Check the write grant before the HTTP layer reads the request body. */
  async authorizePresetWrite(
    principalId: string,
    namespaceId: string,
    presetId?: string,
  ): Promise<void> {
    return this.composition.presets.authorizePresetWrite(principalId, namespaceId, presetId);
  }

  async updatePreset(principalId: string, input: UpdatePresetInput): Promise<Readonly<Preset>> {
    return this.composition.presets.updatePreset(principalId, input);
  }

  /** Returns the AccessBindings removed with the Preset, for its deletion audit. */
  async deletePreset(
    principalId: string,
    namespaceId: string,
    presetId: string,
  ): Promise<readonly RemovedAccessBinding[]> {
    return this.composition.presets.deletePreset(principalId, namespaceId, presetId);
  }

  /**
   * The grant check that opens createConfiguration (no configurationId) or
   * updateConfiguration, alone. The HTTP layer runs it before it reads a write's body (up to
   * about 6 MiB), so a caller without the grant is refused without the body being buffered.
   * Both writes repeat it in their transaction, followed by the Secret binding checks.
   */
  async authorizeConfigurationWrite(
    principalId: string,
    namespaceId: string,
    configurationId?: string,
  ): Promise<void> {
    return this.composition.configurationOperations.authorizeConfigurationWrite(
      principalId,
      namespaceId,
      configurationId,
    );
  }

  /** Bind the configured adapter to the actual durable credential store before use. */
  async activateTokenServiceInstance(driverId: string, storeIdentity: string): Promise<string> {
    return this.composition.credentials.managedCredentialSources.activateTokenServiceInstance(
      driverId,
      storeIdentity,
    );
  }

  currentTokenServiceInstanceId(): string {
    return this.composition.credentials.managedCredentialSources.currentTokenServiceInstanceId();
  }

  async createManagedCredentialSource(
    principalId: string,
    namespaceId: string,
    input: CreateManagedCredentialSourceInput,
    audit: (resource: CredentialSourceReference, phase?: "registration_started") => AuditEvent,
  ): Promise<Readonly<CredentialSourceMetadata>> {
    return this.composition.credentials.managedCredentialSources.createManagedCredentialSource(
      principalId,
      namespaceId,
      input,
      audit,
    );
  }

  async updateManagedCredentialSource(
    principalId: string,
    ref: { readonly namespaceId: string; readonly credentialSourceId: string },
    input: UpdateManagedCredentialSourceInput,
    audit: (resource: CredentialSourceReference, phase?: "update_started") => AuditEvent,
    failureAudit: (reasonCode: string) => AuditEvent,
  ): Promise<Readonly<CredentialSourceMetadata>> {
    return this.composition.credentials.managedCredentialSources.updateManagedCredentialSource(
      principalId,
      ref,
      input,
      audit,
      failureAudit,
    );
  }

  async rotateCredentialSource(
    principalId: string,
    input: RotateCredentialSourceInput,
    failureAudit?: (reasonCode: string) => AuditEvent,
    audit?: AuditEvent,
  ): Promise<CredentialSourceManagementMetadata> {
    return this.composition.credentials.credentialSourceOperations.rotateCredentialSource(
      principalId,
      input,
      audit,
      failureAudit,
    );
  }

  async readCredentialSource(
    principalId: string,
    namespaceId: string,
    credentialSourceId: string,
  ): Promise<CredentialSourceManagementMetadata> {
    return this.composition.credentials.credentialSourceOperations.readCredentialSource(
      principalId,
      namespaceId,
      credentialSourceId,
    );
  }

  async listCredentialSources(
    principalId: string,
    namespaceId: string,
  ): Promise<readonly CredentialSourceManagementMetadata[]> {
    return this.composition.credentials.credentialSourceOperations.listCredentialSources(
      principalId,
      namespaceId,
    );
  }

  async deleteCredentialSource(
    principalId: string,
    namespaceId: string,
    credentialSourceId: string,
    audit?: (
      removedAccessBindings: readonly RemovedAccessBinding[],
      phase?: "retirement_started",
    ) => AuditEvent,
  ): Promise<void> {
    return this.composition.credentials.managedCredentialSources.deleteCredentialSource(
      principalId,
      namespaceId,
      credentialSourceId,
      audit,
    );
  }

  async createConfiguration(
    principalId: string,
    input: CreateConfigurationInput,
  ): Promise<Readonly<Configuration>> {
    return this.composition.configurationOperations.createConfiguration(principalId, input);
  }

  async createServiceAccount(
    principalId: string,
    input: CreateServiceAccountInput,
  ): Promise<Readonly<ServiceAccount>> {
    return this.composition.serviceAccountOperations.createServiceAccount(principalId, input);
  }

  async createServiceAccountCredential(
    principalId: string,
    namespaceId: string,
    serviceAccountId: string,
  ): Promise<Readonly<ServiceAccount>> {
    return this.composition.serviceAccountOperations.createServiceAccountCredential(
      principalId,
      namespaceId,
      serviceAccountId,
    );
  }

  /**
   * `force` matters only for an account holding an issued access token while this API selects
   * no ServiceAccount Driver (no ChatGPT Backend): instead of refusing, it removes the
   * account-owned token Secret and the account, and reports the token as unrevoked. With a
   * Driver selected, force is ignored and the token is revoked as usual, so a revocation that
   * can run is never skipped. Grants, the account lookup, and reference checks are unchanged.
   */
  async deleteServiceAccount(
    principalId: string,
    namespaceId: string,
    serviceAccountId: string,
    options: { readonly force?: boolean } = {},
  ): Promise<ServiceAccountDeletion> {
    return this.composition.serviceAccountOperations.deleteServiceAccount(
      principalId,
      namespaceId,
      serviceAccountId,
      options,
    );
  }

  async getConfiguration(
    principalId: string,
    namespaceId: string,
    configurationId: string,
  ): Promise<Readonly<Configuration>> {
    return this.composition.configurationOperations.getConfiguration(
      principalId,
      namespaceId,
      configurationId,
    );
  }

  /**
   * Permission advice uses these bindings to check whether the caller can
   * operate each saved Credential Source. Require Configuration read, but allow
   * the lookup during provisioning so the permissions response stays available.
   * The provisioning guard still blocks saves.
   */
  async getConfigurationSecretBindingSources(
    principalId: string,
    namespaceId: string,
    configurationId: string,
  ): Promise<Readonly<Record<string, Readonly<ResourceRef>>>> {
    return this.composition.configurationOperations.getConfigurationSecretBindingSources(
      principalId,
      namespaceId,
      configurationId,
    );
  }

  async updateConfiguration(
    principalId: string,
    input: UpdateConfigurationInput,
  ): Promise<Readonly<Configuration>> {
    return this.composition.configurationOperations.updateConfiguration(principalId, input);
  }

  async deleteConfiguration(
    principalId: string,
    namespaceId: string,
    configurationId: string,
  ): Promise<readonly RemovedAccessBinding[]> {
    return this.composition.configurationOperations.deleteConfiguration(
      principalId,
      namespaceId,
      configurationId,
    );
  }

  async startAgentDeviceAuthorization(
    principalId: string,
    namespaceId: string,
    harnessId: string,
    agentId?: string,
    audit?: AuditEvent,
  ) {
    return this.composition.credentials.deviceAuthorization.start(
      principalId,
      namespaceId,
      harnessId,
      agentId,
      audit,
    );
  }

  async pollAgentDeviceAuthorization(
    principalId: string,
    namespaceId: string,
    sessionId: string,
    agentId?: string,
    audit?: DeviceAuthorizationAudit,
  ) {
    return this.composition.credentials.deviceAuthorization.poll(
      principalId,
      namespaceId,
      sessionId,
      agentId,
      audit,
    );
  }

  async cancelAgentDeviceAuthorization(
    principalId: string,
    namespaceId: string,
    sessionId: string,
    agentId?: string,
  ): Promise<void> {
    return this.composition.credentials.deviceAuthorization.cancel(
      principalId,
      namespaceId,
      sessionId,
      agentId,
    );
  }

  async discoverAgentModels(
    principalId: string,
    namespaceId: string,
    input: DiscoverAgentModelsBody,
    readModels: ModelCatalogReader,
  ) {
    return this.composition.setupDiscovery.discoverAgentModels(
      principalId,
      namespaceId,
      input,
      readModels,
    );
  }

  async discoverAgentPlugins(
    principalId: string,
    namespaceId: string,
    input: PluginCatalogInput & { readonly harnessId: string },
    signal?: AbortSignal,
  ): Promise<PluginCatalogPage> {
    return this.composition.pluginDiscovery.discoverPlugins(
      principalId,
      namespaceId,
      { harnessId: input.harnessId },
      input,
      signal,
    );
  }

  async listPluginReleases(principalId: string, namespaceId: string | null) {
    return this.composition.pluginReleases.listPluginReleases(principalId, namespaceId);
  }

  async getPluginReleaseDetails(
    principalId: string,
    namespaceId: string | null,
    query: PluginReleaseDetailsQuery,
  ) {
    return this.composition.pluginReleases.getPluginReleaseDetails(principalId, namespaceId, query);
  }

  async unpublishPluginRelease(
    principalId: string,
    namespaceId: string | null,
    digest: string,
    audit: AuditEvent,
  ) {
    return this.composition.pluginReleases.unpublishPluginRelease(
      principalId,
      namespaceId,
      digest,
      audit,
    );
  }

  async authorizePluginPublication(principalId: string, namespaceId: string | null): Promise<void> {
    return this.composition.pluginReleases.authorizePluginPublication(principalId, namespaceId);
  }

  async requirePluginPackageImport(principalId: string, namespaceId: string | null): Promise<void> {
    return this.composition.pluginReleases.requirePluginPackageImport(principalId, namespaceId);
  }

  async importPluginRelease(
    principalId: string,
    namespaceId: string | null,
    input: PluginReleaseInput,
    publication?: PluginReleasePublication,
  ) {
    return this.composition.pluginReleases.importPluginRelease(
      principalId,
      namespaceId,
      input,
      publication,
    );
  }

  async lookupChannelDirectory(
    principalId: string,
    namespaceId: string,
    input: LookupChannelDirectoryInput,
    signal?: AbortSignal,
  ): Promise<ChannelDirectoryResult> {
    return this.composition.setupDiscovery.lookupChannelDirectory(
      principalId,
      namespaceId,
      input,
      signal,
    );
  }

  async discoverAgentPluginDetails(
    principalId: string,
    namespaceId: string,
    input: PluginDetailsInput & { readonly harnessId: string },
    signal?: AbortSignal,
    readMcpTools?: McpToolReader,
  ): Promise<PluginCatalogEntry> {
    return this.composition.pluginDiscovery.discoverPluginDetails(
      principalId,
      namespaceId,
      { harnessId: input.harnessId },
      input,
      signal,
      readMcpTools,
    );
  }

  async getSavedAgentPluginPolicyCapabilities(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ) {
    return this.composition.pluginDiscovery.getSavedAgentPluginPolicyCapabilities(
      principalId,
      namespaceId,
      agentId,
    );
  }

  async discoverSavedAgentPlugins(
    principalId: string,
    namespaceId: string,
    agentId: string,
    input: PluginCatalogInput,
    signal?: AbortSignal,
  ): Promise<PluginCatalogPage> {
    return this.composition.pluginDiscovery.discoverPlugins(
      principalId,
      namespaceId,
      { agentId },
      input,
      signal,
    );
  }

  async discoverSavedAgentPluginDetails(
    principalId: string,
    namespaceId: string,
    agentId: string,
    input: PluginDetailsInput,
    signal?: AbortSignal,
    readMcpTools?: McpToolReader,
  ): Promise<PluginCatalogEntry> {
    return this.composition.pluginDiscovery.discoverPluginDetails(
      principalId,
      namespaceId,
      { agentId },
      input,
      signal,
      readMcpTools,
    );
  }

  async discoverConfigurations(
    principalId: string,
    context: ConfigurationContext,
  ): Promise<readonly DriverConfigurationDescriptor[]> {
    return this.composition.setupDiscovery.discoverConfigurations(principalId, context);
  }

  async getInstallationAgentSystemPrompt(principalId: string) {
    return this.composition.agentSystemPrompts.get(principalId);
  }

  async updateInstallationAgentSystemPrompt(
    principalId: string,
    template: string | null,
    requestId?: string,
  ) {
    return this.composition.agentSystemPrompts.update(principalId, template, requestId);
  }

  async initializeSandboxNetworkPolicyCeiling(actorId?: string) {
    return this.composition.sandboxPolicyOperations.initializeSandboxNetworkPolicyCeiling(actorId);
  }
  async getInstallationSandboxNetworkPolicyCeiling(principalId: string) {
    return this.composition.sandboxPolicyOperations.getInstallationSandboxNetworkPolicyCeiling(
      principalId,
    );
  }
  async validateInstallationSandboxNetworkPolicyCeiling(
    principalId: string,
    expectedVersion: number,
    rules: unknown,
  ) {
    return this.composition.sandboxPolicyOperations.validateInstallationSandboxNetworkPolicyCeiling(
      principalId,
      expectedVersion,
      rules,
    );
  }
  async updateInstallationSandboxNetworkPolicyCeiling(
    principalId: string,
    expectedVersion: number,
    rules: readonly SandboxNetworkGrant[],
  ) {
    return this.composition.sandboxPolicyOperations.updateInstallationSandboxNetworkPolicyCeiling(
      principalId,
      expectedVersion,
      rules,
    );
  }

  /** Authorize large policy requests before HTTP reads their body; admission repeats this check. */
  async authorizeAgentSandboxPolicyWrite(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    operation: "save" | "apply" = "save",
  ): Promise<void> {
    return this.composition.sandboxPolicyOperations.authorizeAgentSandboxPolicyWrite(
      principalId,
      namespaceId,
      agentId,
      facet,
      operation,
    );
  }

  async validateAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    expectedVersion: number,
    additions: unknown,
    resolveHarness?: HarnessResolver,
  ): Promise<ConfigurationResult<SandboxPolicyPreview>> {
    return this.composition.sandboxPolicyOperations.validateAgentSandboxPolicy(
      principalId,
      namespaceId,
      agentId,
      facet,
      expectedVersion,
      additions,
      resolveHarness,
    );
  }

  /** Check only the policy grant after the caller has read the Agent. */
  canReadAgentSandboxPolicy(
    principalId: string,
    agent: Pick<Agent, "id" | "namespaceId">,
  ): Promise<boolean> {
    return this.composition.sandboxPolicyOperations.canReadAgentSandboxPolicy(principalId, agent);
  }

  async getAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
  ) {
    return this.composition.sandboxPolicyOperations.getAgentSandboxPolicy(
      principalId,
      namespaceId,
      agentId,
      facet,
    );
  }

  // TODO: Replace this temporary admission switch with the platform Guardrails primitive.
  async TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    enabled: boolean,
  ): Promise<Readonly<Agent>> {
    return this.composition.sandboxPolicyOperations.setAgentSandboxPolicyEditing(
      principalId,
      namespaceId,
      agentId,
      facet,
      enabled,
    );
  }

  async updateAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    expectedVersion: number,
    additions: unknown,
    resolveHarness?: HarnessResolver,
  ): Promise<Readonly<SandboxPolicy>> {
    return this.composition.sandboxPolicyOperations.updateAgentSandboxPolicy(
      principalId,
      namespaceId,
      agentId,
      facet,
      expectedVersion,
      additions,
      resolveHarness,
    );
  }

  async applyAgentSandboxPolicy(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    expectedVersion: number,
    revisionId: string,
    additions?: unknown,
    resolveHarness?: HarnessResolver,
  ): Promise<Readonly<SandboxPolicy>> {
    return this.composition.sandboxPolicyOperations.applyAgentSandboxPolicy(
      principalId,
      namespaceId,
      agentId,
      facet,
      expectedVersion,
      revisionId,
      additions,
      resolveHarness,
    );
  }

  async readAgentSandboxRecommendations(
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
    revisionId: string,
    admitRead: (
      read: () => Promise<SandboxPolicyRecommendations>,
    ) => Promise<SandboxPolicyRecommendations>,
  ): Promise<SandboxPolicyRecommendations> {
    return this.composition.sandboxPolicyOperations.readAgentSandboxRecommendations(
      principalId,
      namespaceId,
      agentId,
      facet,
      revisionId,
      admitRead,
    );
  }

  /** @internal Fastify completes GitHub discovery before opening its audited mutation. */
  prepareCreateAgent(
    principalId: string,
    input: CreateAgentInput,
    resolveHarness?: HarnessResolver,
    configurationPreparation?: AgentConfigurationPreparation,
  ) {
    return this.composition.agentDrafts.prepareCreateAgent(
      principalId,
      { ...input },
      resolveHarness,
      configurationPreparation,
    );
  }

  async createAgent(
    principalId: string,
    input: CreateAgentInput,
    resolveHarness?: HarnessResolver,
    configurationPreparation?: AgentConfigurationPreparation,
  ): Promise<Readonly<Agent>> {
    const create = await this.prepareCreateAgent(
      principalId,
      input,
      resolveHarness,
      configurationPreparation,
    );
    return create();
  }

  /**
   * Create Agent's preflight, for a Configuration the caller has not saved yet: createConfiguration's
   * content and Driver admission, then createAgent's checks of plugin selections and initial workspace files
   * against those values, with their messages, under createAgent's `agent:create` check. A
   * refusal is reported before the caller saves its Secret or Configuration. It writes nothing.
   * With `harnessAuth`, Agent save's Harness authentication check against the Compute Driver runs
   * too, so a refusal that depends only on the Agent's topology (finding 2391) is reported here.
   * With `configuration.secretBindings`, a foreign-Namespace reference or a channel credential
   * reference without a binding is refused as Configuration create would; the bound Secrets
   * are not read.
   * Checks that need saved resources (the bound Secrets, the Harness authentication source and
   * credential sources) or live repository policy stay with those writes.
   * With `name`, a name another Agent in the Namespace has is refused last, with create's 409
   * (finding 2420), so the form saves no Secret or Configuration for it. The check is advisory:
   * the store's unique name still refuses a create that races it.
   * `resolveHarness` as in createAgent.
   */
  async validateAgentCreate(
    principalId: string,
    input: ValidateAgentCreateInput,
    resolveHarness?: HarnessResolver,
  ): Promise<void> {
    return this.composition.agentDrafts.validateAgentCreate(principalId, input, resolveHarness);
  }

  async listAgentStandingApprovals(principalId: string, namespaceId: string, agentId: string) {
    return this.composition.repositoryPolicy.listAgentStandingApprovals(
      principalId,
      namespaceId,
      agentId,
    );
  }

  /** A review projection only: it neither creates nor extends authority. */
  async listAgentStandingApprovalScopes(principalId: string, namespaceId: string, agentId: string) {
    return this.composition.repositoryPolicy.listAgentStandingApprovalScopes(
      principalId,
      namespaceId,
      agentId,
    );
  }

  /** Denial commits independently of configuration, provider availability or runtime cleanup. */
  async removeAgentStandingApproval(
    principalId: string,
    input: RemoveStandingApprovalInput,
  ): Promise<void> {
    return this.composition.repositoryPolicy.removeAgentStandingApproval(principalId, input);
  }

  /**
   * `resolveHarness` (the deploy route's resolver) lets the save refuse a Harness/mode
   * mismatch and the Compute Driver's checks of the Agent against its Configuration, as
   * deployment would. Without it only the Sandbox execution-mode rule runs.
   */
  async updateAgent(
    principalId: string,
    input: UpdateAgentInput,
    resolveHarness?: HarnessResolver,
  ): Promise<Readonly<Agent>> {
    const update = await this.prepareUpdateAgent(principalId, input, resolveHarness);
    return update();
  }

  /** @internal As for create, never accept a caller-supplied discovery result. */
  prepareUpdateAgent(
    principalId: string,
    input: UpdateAgentInput,
    resolveHarness?: HarnessResolver,
  ) {
    return this.composition.agentDrafts.prepareUpdateAgent(
      principalId,
      { ...input },
      resolveHarness,
    );
  }

  async recoverAgentFirstDeployment(
    principalId: string,
    input: DeployAgentInput,
    intent: FirstDeploymentIntent,
  ): Promise<Readonly<FirstDeploymentReceipt> | null> {
    return this.composition.deploymentRequests.recoverAgentFirstDeployment(
      principalId,
      input,
      intent,
    );
  }

  async deployAgentFirst(
    principalId: string,
    input: DeployAgentInput,
    intent: FirstDeploymentIntent,
    resolveHarness: HarnessResolver,
    auditEvent?: DeploymentAudit,
  ): Promise<Readonly<FirstDeploymentReceipt>> {
    return this.composition.deploymentRequests.deployAgentFirst(
      principalId,
      input,
      intent,
      resolveHarness,
      auditEvent,
    );
  }

  async deployAgent(
    principalId: string,
    input: DeployAgentInput,
    resolveHarness: HarnessResolver,
  ): Promise<Readonly<AgentRevision>> {
    return (await this.deployAgentWithAuthorization(principalId, input, resolveHarness)).revision;
  }

  async deployAgentWithAuthorization(
    principalId: string,
    input: DeployAgentInput,
    resolveHarness: HarnessResolver,
    auditEvent?: DeploymentAudit,
  ): Promise<Readonly<AuthorizedAgentDeployment>> {
    return this.composition.deploymentRequests.deployAgentWithAuthorization(
      principalId,
      input,
      resolveHarness,
      auditEvent,
    );
  }

  async pushAgentCredentials(
    principalId: string,
    input: PushAgentCredentialsInput,
    audit: AgentCredentialPushAudit,
  ): Promise<readonly AgentCredentialPushResult[]> {
    return this.composition.agentCredentialRetry.pushAgentCredentials(principalId, input, audit);
  }

  async withdrawAgentCredentialSource(
    principalId: string,
    input: AgentCredentialSourceInput,
  ): Promise<Readonly<CredentialWithdrawalStatus>> {
    return this.composition.agentCredentialWithdrawal.withdrawAgentCredentialSource(
      principalId,
      input,
    );
  }

  async readAgentCredentialWithdrawal(
    principalId: string,
    input: AgentCredentialSourceInput,
  ): Promise<Readonly<CredentialWithdrawalStatus>> {
    return this.composition.agentCredentialWithdrawal.readAgentCredentialWithdrawal(
      principalId,
      input,
    );
  }

  async stopAgent(
    principalId: string,
    namespaceId: string,
    agentId: string,
    expectedActiveRevisionId?: string,
  ): Promise<Readonly<Agent>> {
    return this.composition.agentTermination.stopAgent(
      principalId,
      namespaceId,
      agentId,
      expectedActiveRevisionId,
    );
  }

  /**
   * Begin or retry logical deletion of one exact, authorized, empty Namespace.
   * Driver effects remain deferred to handleNamespaceLifecycle().
   */
  async deleteNamespace(principalId: string, namespaceId: string): Promise<Readonly<Namespace>> {
    return this.composition.namespaces.deleteNamespace(principalId, namespaceId);
  }

  async deleteAgent(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<Agent>> {
    return this.composition.agentTermination.deleteAgent(principalId, namespaceId, agentId);
  }

  /** Observe resources only; the caller owns authorization, claims, and status commits. */
  async observeNamespaceLifecycle(
    namespace: Readonly<Namespace>,
    target: "ready" | "deleted",
    signal: AbortSignal,
    record: (evidence: NamespaceLifecycleEvidence) => void | Promise<void>,
    options?: NamespaceLifecycleOptions,
  ): Promise<NamespaceEnsureResult | NamespaceDeleteResult> {
    return this.composition.observeNamespaceLifecycle(namespace, target, signal, record, options);
  }

  /**
   * Execute one deterministic Namespace lifecycle attempt for a claimed work item.
   * This is a reusable conformance harness, not a polling production worker.
   */
  async handleNamespaceLifecycle(
    actorId: string,
    namespaceId: string,
    target: "ready" | "deleted",
  ): Promise<Readonly<Namespace> | undefined> {
    return this.composition.namespaces.handleNamespaceLifecycle(actorId, namespaceId, target);
  }

  /** Stage resources, reconciliation intents, and audit evidence as one unit. */
  async transact<T>(
    work: (state: PlatformUnitOfWork) => Promise<T>,
    options?: Parameters<ControllerTransactions["transact"]>[1],
  ): Promise<T> {
    return this.composition.transactions.transact(work, options);
  }

  /** Share one read snapshot, and so one IAM policy load, across the IAM decisions in `work`. */
  async readSnapshot<T>(work: () => Promise<T>): Promise<T> {
    return this.composition.transactions.readSnapshot(work);
  }

  /** Compensate a Driver side effect if the owning resource transaction fails. */
  registerRollback(rollback: () => Promise<void>): void {
    this.composition.transactions.registerRollback(rollback);
  }

  pendingOperations(): readonly Readonly<ReconciliationOperation>[] {
    return this.composition.pendingOperations();
  }
}
