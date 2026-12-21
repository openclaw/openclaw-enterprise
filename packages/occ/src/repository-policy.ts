import type { SandboxDeploymentNetworkGrant } from "@openclaw-enterprise/contracts";
import type { ManagedCredentialSources } from "./managed-credential-sources.ts";
import {
  onlyRemovesRepositories,
  createLiveRepositoryOperations,
  staleRepositoryPolicy,
  type GitHubAssignment,
  type LiveRepositoryPolicy,
  type LoadRepositoryPolicy,
  type RepositoryDraftReview,
  type RepositoryPicker,
} from "./live-repository-policy.ts";
import { withdrawAgentRepositoryAccess } from "./github-withdrawal.ts";
import {
  type RepositoryNetworkPolicyCeiling,
  isInstallationRepositoryProfile,
  repositoryAccessSelections,
  type Agent,
  type AdmittedRepositoryBinding,
  type BackendDefinition,
  type ComputeDriver,
  type CredentialProxyDriver,
  type CredentialInjectionRule,
  type DeploymentRequestMatch,
  type GitHubAppInstallationCredentialSource,
  type GitHubAppRepositorySelection,
  type StaticCredentialSource,
  type RepositoryAccess,
  type RepositoryBindingRequest,
  type RepositoryBindingSelection,
  type RepositoryCredentialResolution,
  type RepositoryOption,
  type RepositoryOptions,
  type RepositoryNetworkGrant,
  type RepositoryPolicyDriver,
  type RepositoryRevisionState,
  type SourceBackedRepositoryRevisionState,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
  codexProxiesRepositoryBroker,
  codexRepositoryBrokerNetworkProxy,
  type OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import type { InstalledDriver } from "./installed-driver.ts";
import { validateRepositoryTopology } from "./agent-harness-topology.ts";
import {
  type RepositoryPolicyResolution,
  delegatedRepositoryCeiling,
  repositoryGrantAuthority,
  repositoryNetworkLimitForSelection,
  type RepositoryGrantPolicy,
  assertSelectedRepositoryGrants,
} from "./repository-network-policy.ts";
import { isDeepStrictEqual } from "node:util";
import {
  asRecord,
  hasControlCharacter,
  immutableCopy,
  isNonEmptyString,
} from "@openclaw-enterprise/utils";
import {
  normalizedRepositoryAccess,
  repositoryAccessAuthorizesStagedRevision,
  validAdmittedRepositoryBindings,
  validRepositoryAccess,
  validRepositoryRevisionState,
  type ResolveStagedRepositoryBinding,
} from "./repository-credential-validation.ts";
import {
  DependencyUnavailableError,
  DriverSelectionError,
  InstallationRepositoryAccessRetiredError,
  RepositoryBindingSelectionError,
  RepositoryDriverNotConfiguredError,
  RepositoryOptionsUnavailableError,
  ResourceStateConflictError,
  SandboxRepositoryRecipientUnverifiedError,
  SavedRepositorySelectionError,
  ScopeViolationError,
  ConfigurationHarnessError,
} from "./errors.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import { unchangedDriver, type DriverRegistry, type RegisteredDriver } from "./driver-registry.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { exactNamespace, namespaceIdentity } from "./resource-scope.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import {
  eligibleRepositoryApprovalScope,
  repositoryApprovalFingerprint,
  STANDING_APPROVAL_REFUSALS,
} from "./repository-approval.ts";

interface SelectedRepositoryPolicyOwner {
  readonly driver: RepositoryPolicyDriver;
  readonly admission: InstallationRepositoryAdmission | undefined;
  readonly unchanged: () => boolean;
}

export type SupportsStagedRepositoryRecipient = (input: {
  readonly compute: ComputeDriver;
  readonly sandbox: SandboxDriver;
  readonly proxy: CredentialProxyDriver;
  readonly harness: RevisionHarnessDescriptor;
}) => boolean;

export type StagedRepositorySource = GitHubAppInstallationCredentialSource | StaticCredentialSource;

export interface ExistingRepositorySource {
  readonly sourceId: string;
  readonly resolveGrants: (
    source: Readonly<StagedRepositorySource>,
  ) => readonly RepositoryNetworkGrant[] | undefined;
}

export type StagedRepositoryCeiling = (input: {
  readonly namespaceId: string;
  readonly source: Readonly<StagedRepositorySource>;
  readonly bindings: readonly AdmittedRepositoryBinding[];
  readonly ceiling: RepositoryNetworkPolicyCeiling;
}) => RepositoryNetworkPolicyCeiling;

export type RepositoryTokenChoice = (
  input: Parameters<StagedRepositoryCeiling>[0],
) => (RepositoryNetworkGrant & { readonly permissionGroup: string }) | undefined;

export type PrepareStagedRepositorySource = (input: {
  readonly namespaceId: string;
  readonly access: RepositoryAccess;
  readonly bindings: readonly AdmittedRepositoryBinding[];
  readonly ceiling: RepositoryNetworkPolicyCeiling;
}) =>
  | {
      readonly scope: GitHubAppRepositorySelection;
      readonly resolveGrants: (
        source: Readonly<StagedRepositorySource>,
      ) => readonly RepositoryNetworkGrant[] | undefined;
    }
  | ExistingRepositorySource
  | undefined;

export interface StagedRepositorySelection {
  readonly source: Readonly<StagedRepositorySource>;
  readonly grants: readonly RepositoryNetworkGrant[];
}

export type StagedRepositoryCredentialAdmission = (input: {
  readonly namespaceId: string;
  readonly source: Readonly<StagedRepositorySource>;
  readonly bindings: readonly AdmittedRepositoryBinding[];
  readonly grants: readonly RepositoryNetworkGrant[];
  readonly ceiling: RepositoryNetworkPolicyCeiling;
  readonly sandbox?: SandboxDriver | undefined;
  readonly enforceAdmissionOptOut?: boolean;
}) =>
  | {
      readonly credentialRequests: readonly CredentialInjectionRule[];
      readonly publicRepositoryMetadataRequests: readonly DeploymentRequestMatch[];
      readonly deploymentNetworkGrants?: readonly SandboxDeploymentNetworkGrant[];
    }
  | undefined;

export interface RepositoryPolicyDependencies {
  readonly installationId: string;
  readonly verifyGitHubMembership: ManagedCredentialSources["verifyGitHubMembership"];
  readonly tokenServiceInstanceId: () => string;
  readonly discoveryTimeoutMs: number;
  readonly selectedCredentialDeliveryOwner: () => InstalledDriver;
  readonly supportsStagedRepositoryRecipient: SupportsStagedRepositoryRecipient | undefined;
  readonly repositoryCredentialAdmission: StagedRepositoryCredentialAdmission | undefined;
  readonly stagedRepositoryCeiling: StagedRepositoryCeiling | undefined;
  readonly repositoryTokenChoice: RepositoryTokenChoice | undefined;
  readonly prepareStagedRepositorySource: PrepareStagedRepositorySource | undefined;
  readonly resolveStagedRepositoryBinding: ResolveStagedRepositoryBinding | undefined;
  readonly validateDeploymentGitHubAppClient: (
    namespaceId: string,
    clientId: string,
    appId: string | undefined,
    draftState: PlatformUnitOfWork,
    installationId?: string,
  ) => Promise<void>;
  readonly repositoryNetworkPolicyCeiling: RepositoryNetworkPolicyCeiling;
  readonly drivers: Pick<DriverRegistry, "hasSelection" | "selection">;
  readonly selectedRepository: () => RepositoryPolicyDriver;
  readonly selectedCompute: () => ComputeDriver;
  readonly backends: ReadonlyMap<string, BackendDefinition>;
  readonly sandboxDriver: () => SandboxDriver | undefined;
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "authorizeAgentPrincipal" | "authorizationDecision" | "canRead"
  >;
  readonly holdNamespacePolicyActor: (
    state: PlatformUnitOfWork,
    principalId: string,
  ) => Promise<void>;
  readonly transactions: Pick<
    ControllerTransactions,
    "read" | "transact" | "requireIndependentMutation"
  >;
  readonly getUpdatableAgent: (
    principalId: string,
    namespaceId: string,
    agentId: string,
  ) => Promise<Readonly<Agent>>;
  readonly timestamp: () => string;
  readonly requestAuditId: () => string | undefined;
}

export type InstallationRepositoryAdmission = Readonly<{
  policyMode?: "built-in";
  live?: LoadRepositoryPolicy;
  policy: RepositoryPolicyDriver &
    RepositoryGrantPolicy & {
      listCatalog(input: { readonly namespaceId: string }): Promise<RepositoryOptions>;
      resolveBindings(input: {
        readonly namespaceId: string;
        readonly bindings: readonly RepositoryBindingRequest[];
      }): RepositoryCredentialResolution;
    };
  backendId: string;
}>;

export interface RemoveStandingApprovalInput {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly approvalId: string;
  readonly expectedGeneration: number;
  readonly repositoryRef?: string;
}

export type RepositoryStandingApprovalChange = {
  readonly repositoryRef: string;
  readonly approvalId: string;
} & (
  | {
      readonly approved: true;
      readonly duration: "until-removed";
      readonly expectedScopeFingerprint: string;
    }
  | { readonly approved: false; readonly expectedGeneration: number }
);

function validRepositorySelector(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function validRepositoryOption(value: unknown): value is RepositoryOption {
  const option = asRecord(value);
  const displayName = option?.displayName;
  const allowedProfiles = option?.allowedProfiles;
  return (
    validRepositorySelector(option?.repositoryRef) &&
    isNonEmptyString(displayName) &&
    displayName.length <= 200 &&
    !hasControlCharacter(displayName) &&
    (option?.description === undefined ||
      (isNonEmptyString(option.description) &&
        Array.from(option.description).length <= 512 &&
        !hasControlCharacter(option.description))) &&
    Array.isArray(allowedProfiles) &&
    allowedProfiles.length >= 1 &&
    allowedProfiles.length <= 16 &&
    new Set(allowedProfiles).size === allowedProfiles.length &&
    allowedProfiles.every(validRepositorySelector)
  );
}

function includesBinding(
  candidates: readonly RepositoryBindingSelection[] | undefined,
  expected: RepositoryBindingSelection,
): boolean {
  return (
    candidates?.some(
      (binding) =>
        binding.repositoryRef === expected.repositoryRef && binding.profile === expected.profile,
    ) === true
  );
}

export function validateRepositoryDeliveryProfiles(
  bindings: readonly Pick<RepositoryBindingSelection, "profile">[],
): void {
  if (bindings.some(({ profile }) => isInstallationRepositoryProfile(profile))) {
    throw new InstallationRepositoryAccessRetiredError();
  }
}

// An Agent with repository bindings reaches the repository credential broker through the
// Codex network proxy in its Harness. Compute preparation refused a proxy setting that blocks
// the broker only after a dedicated deployment stopped the running revision; Agent save,
// provisioning and deployment refuse it first, with the rule preparation applies (finding
// 2350). Preparation alone knows the broker host, from the prepared material, so it still
// refuses a deny of that host. A Sandbox with its own repository path receives the material
// from the worker instead and gets no broker policy.
export function validateRepositoryBrokerNetworkProxy(
  harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
  configuration: Readonly<OpenClawConfigurationDocument>,
  sandbox: SandboxDriver | undefined,
): void {
  if (sandbox?.repositoryAccess !== undefined || !codexProxiesRepositoryBroker(harness)) {
    return;
  }
  const proxy = codexRepositoryBrokerNetworkProxy(configuration);
  if ("refusal" in proxy) {
    throw new ConfigurationHarnessError(proxy.refusal);
  }
}

export function createRepositoryPolicyOperations(dependencies: RepositoryPolicyDependencies) {
  let installationRepositoryAdmission: InstallationRepositoryAdmission | undefined;
  let builtInRepositoryIdentity: RegisteredDriver | undefined;

  function bindInstallation(
    repositoryAdmission: InstallationRepositoryAdmission | undefined,
    backends: readonly BackendDefinition[],
  ): void {
    if (
      repositoryAdmission === undefined &&
      backends.some((backend) => "repo" in backend.drivers)
    ) {
      throw new DriverSelectionError(
        "The Installation requires an explicit repository admission owner.",
      );
    }
    if (repositoryAdmission !== undefined) {
      const backend = dependencies.backends.get(repositoryAdmission.backendId);
      if (backend?.type !== "github" || backend.drivers.repo !== repositoryAdmission.policy.id) {
        throw new DriverSelectionError("Repository admission must bind its exact owning Backend.");
      }
      if (
        repositoryAdmission.policyMode !== undefined &&
        repositoryAdmission.policyMode !== "built-in"
      ) {
        throw new DriverSelectionError("The repository policy mode is invalid.");
      }
      if (repositoryAdmission.policyMode === "built-in") {
        const policy = repositoryAdmission.policy;
        const identity: RegisteredDriver = Object.freeze({
          driver: policy,
          id: policy.id,
          capability: policy.capability,
          implementation: policy.implementation,
        });
        if (
          identity.capability !== "repo" ||
          !isNonEmptyString(identity.implementation) ||
          !unchangedDriver(identity)
        ) {
          throw new DriverSelectionError("The bound repository policy is unavailable.");
        }
        builtInRepositoryIdentity = identity;
      }
      installationRepositoryAdmission = Object.freeze({ ...repositoryAdmission });
    }
  }

  function hasBuiltInRepositoryPolicy(): boolean {
    return installationRepositoryAdmission?.policyMode === "built-in";
  }

  function builtInBackendDriver(): RepositoryPolicyDriver | undefined {
    if (installationRepositoryAdmission?.policyMode !== "built-in") {
      return undefined;
    }
    const owner = repositoryPermissionOwner(installationRepositoryAdmission);
    if (owner === undefined) {
      throw new DriverSelectionError("The bound repository policy is unavailable.");
    }
    return owner.driver;
  }

  function repositoryPermissionOwner(
    admission: InstallationRepositoryAdmission | undefined,
  ): SelectedRepositoryPolicyOwner | undefined {
    if (admission?.policyMode === "built-in") {
      const identity = builtInRepositoryIdentity;
      if (
        identity === undefined ||
        identity.driver !== admission.policy ||
        !unchangedDriver(identity)
      ) {
        return undefined;
      }
      return {
        driver: admission.policy,
        admission,
        unchanged: () => unchangedDriver(identity),
      };
    }
    let driver: RepositoryPolicyDriver;
    try {
      driver = dependencies.selectedRepository();
    } catch {
      return undefined;
    }
    if (admission !== undefined && admission.policy !== driver) {
      throw new DependencyUnavailableError("The bound repository admission owner is not selected.");
    }
    return {
      driver,
      admission,
      unchanged: () => {
        const selected = dependencies.drivers.selection("repo");
        return selected?.driver === driver && unchangedDriver(selected);
      },
    };
  }

  function selectedStandingRepositoryAdmission(): InstallationRepositoryAdmission | undefined {
    const admission = installationRepositoryAdmission;
    return admission?.policyMode === "built-in" ||
      admission?.policy === dependencies.drivers.selection("repo")?.driver
      ? admission
      : undefined;
  }

  function repositoryConfigured(): boolean {
    return hasBuiltInRepositoryPolicy() || dependencies.drivers.hasSelection("repo");
  }

  function usesLiveGitHubPolicy() {
    return installationRepositoryAdmission?.live !== undefined;
  }

  const {
    authorizeAssignment,
    editableAssignment,
    reviewRepositoryDraft,
    reviewRepositoryAccess,
    lockLiveReview,
    liveOptions,
  } = createLiveRepositoryOperations(dependencies, () => installationRepositoryAdmission?.live);

  async function configuredRepositoryTokenOption(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    repositoryRef: string,
    admission: InstallationRepositoryAdmission,
  ) {
    const resolved = resolveRepositoryBindings(
      namespaceId,
      [{ repositoryRef, profile: "github-repository" }],
      "request",
      admission,
    );
    const sourceId = resolved?.resolution.credentialSourceId;
    if (!sourceId) {
      return undefined;
    }
    const { authority } = dependencies;
    if (
      !(await authority.canRead(principalId, {
        kind: "credential_source",
        namespaceId,
        id: sourceId,
      }))
    ) {
      return null;
    }
    const source = await state.credentialSources.findCredentialSource(namespaceId, sourceId);
    if (
      source?.type !== "static" ||
      source.tokenServiceInstanceId !== dependencies.tokenServiceInstanceId()
    ) {
      return null;
    }
    const choice = dependencies.repositoryTokenChoice?.({
      namespaceId,
      source,
      bindings: resolved.resolution.bindings,
      ceiling: dependencies.repositoryNetworkPolicyCeiling,
    });
    return choice ? { ...choice, sourceId, sourceName: source.name } : null;
  }

  async function listRepositoryOptions(
    principalId: string,
    namespaceId: string,
    agentId?: string,
    query: Partial<GitHubAssignment> = {},
  ): Promise<RepositoryPicker> {
    namespaceIdentity(namespaceId);
    const assigned = await editableAssignment(principalId, namespaceId, agentId);
    const namespace = await dependencies.transactions.read((state) =>
      exactNamespace(state, namespaceId),
    );
    // Checked after authorization: the conflict names the Namespace state.
    if (namespace.status !== "provisioning" && namespace.status !== "ready") {
      throw new ResourceStateConflictError("The Namespace does not accept new Agents.");
    }
    // No repository settings is a fixed Installation state, not an outage: answer no options
    // and say why, as Agent save names it (finding 2387).
    if (!repositoryConfigured()) {
      return Object.freeze({ options: Object.freeze([]), notConfigured: true });
    }
    let compute: ComputeDriver;
    try {
      compute = dependencies.selectedCompute();
    } catch {
      throw new RepositoryOptionsUnavailableError(
        "The selected Compute Driver cannot support repository options.",
      );
    }
    if (compute.validateRepositoryCredentialSupport === undefined) {
      throw new RepositoryOptionsUnavailableError(
        "The selected Compute Driver cannot support repository options.",
      );
    }
    const sandboxDriverId = dependencies.sandboxDriver()?.id;
    try {
      compute.validateRepositoryCredentialSupport(sandboxDriverId);
    } catch (error) {
      throw new RepositoryOptionsUnavailableError(
        error instanceof SandboxRepositoryRecipientUnverifiedError
          ? error.message
          : "The selected Compute Driver cannot support repository options with this composition.",
      );
    }
    if (usesLiveGitHubPolicy()) {
      if (namespace.status !== "ready") {
        throw new ResourceStateConflictError(
          "The Namespace must be ready to discover GitHub repositories.",
        );
      }
      return liveOptions(principalId, namespaceId, agentId, assigned, query);
    }
    if (query.githubAppClientId || query.githubInstallationId) {
      return staleRepositoryPolicy();
    }
    const owner = repositoryPermissionOwner(installationRepositoryAdmission);
    if (owner === undefined) {
      throw new RepositoryOptionsUnavailableError(
        "The selected repository credential Driver is unavailable.",
      );
    }
    const { driver, admission } = owner;
    let result: RepositoryOptions;
    try {
      const input = { namespaceId: namespace.id };
      result = await (admission === undefined
        ? driver.listOptions(input)
        : admission.policy.listCatalog(input));
    } catch {
      throw new DependencyUnavailableError(
        "The selected repository credential Driver could not list repository options.",
      );
    }
    if (
      !result ||
      !Array.isArray(result.options) ||
      result.options.length > 1001 ||
      !result.options.every(validRepositoryOption) ||
      new Set(result.options.map((option) => option.repositoryRef)).size !==
        result.options.length ||
      !owner.unchanged()
    ) {
      throw new DependencyUnavailableError(
        "The selected repository credential Driver returned invalid repository options.",
      );
    }
    // Configured App limits require Installation administration and Namespace-wide policy read.
    // PAT choices are qualified separately against the readable Source and its current ceiling.
    const { authority } = dependencies;
    const showLimits =
      admission !== undefined &&
      result.options.some((option) => "githubRepository" in option) &&
      (
        await authority.authorizationDecision(principalId, "administer", {
          kind: "installation",
          id: dependencies.installationId,
        })
      ).decision.allowed &&
      (await authority.canRead(principalId, { kind: "agent", namespaceId, id: namespaceId })) &&
      (await authority.canRead(principalId, {
        kind: "sandbox_policy",
        namespaceId,
        id: namespaceId,
      }));
    const grantAuthority = showLimits
      ? repositoryGrantAuthority(namespaceId, admission?.policy, owner.unchanged)
      : undefined;
    const optionLimit = (repository: string) => {
      if (!grantAuthority) {
        return undefined;
      }
      const limit = repositoryNetworkLimitForSelection(
        dependencies.repositoryNetworkPolicyCeiling,
        repository,
        dependencies.stagedRepositoryCeiling !== undefined,
      );
      if (!limit) {
        return undefined;
      }
      // An owner supplied by the configured limit is provisional until Deploy verifies the Source.
      const [allowed] = delegatedRepositoryCeiling(
        [{ repository, access: limit.access }],
        grantAuthority,
      );
      return allowed && { ...allowed, repository: limit.repository };
    };
    const tokenChoices = await dependencies.transactions.read(async (view) => {
      const choices = new Map<
        string,
        Awaited<ReturnType<typeof configuredRepositoryTokenOption>>
      >();
      if (admission && dependencies.repositoryTokenChoice) {
        for (const option of result.options) {
          if (
            "githubRepository" in option &&
            option.allowedProfiles.includes("github-repository")
          ) {
            choices.set(
              option.repositoryRef,
              await configuredRepositoryTokenOption(
                view,
                principalId,
                namespaceId,
                option.repositoryRef,
                admission,
              ),
            );
          }
        }
      }
      return choices;
    });
    if (!owner.unchanged()) {
      throw new DependencyUnavailableError("The repository policy changed while listing options.");
    }
    return immutableCopy({
      options: result.options.flatMap(
        ({ repositoryRef, displayName, allowedProfiles, description, ...provider }) => {
          const profiles = allowedProfiles.filter(
            (profile) => !isInstallationRepositoryProfile(profile),
          );
          const githubTokenSelection = tokenChoices.get(repositoryRef);
          if (
            profiles.length === 0 ||
            githubTokenSelection === null ||
            (githubTokenSelection && !agentId)
          ) {
            return [];
          }
          // Never accept a provider-supplied limit or infer identity from display names.
          const githubAccess =
            !githubTokenSelection &&
            "githubRepository" in provider &&
            typeof provider.githubRepository === "string" &&
            profiles.includes("github-repository")
              ? optionLimit(provider.githubRepository)
              : undefined;
          return [
            {
              repositoryRef,
              displayName,
              allowedProfiles: profiles,
              ...(description === undefined ? {} : { description }),
              ...(githubAccess === undefined ? {} : { githubAccess }),
              ...(githubTokenSelection && { githubTokenSelection }),
            },
          ];
        },
      ),
    });
  }

  async function listAgentStandingApprovals(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ) {
    await dependencies.authority.authorize(principalId, "administer", {
      kind: "agent",
      id: agentId,
      namespaceId,
    });
    return dependencies.transactions.read(async (state) => {
      await exactNamespace(state, namespaceId);
      if (!(await state.agents.findAgent(namespaceId, agentId))) {
        throw new ScopeViolationError("Agent does not belong to the exact Namespace.");
      }
      return (await state.repositorySessions.listStandingApprovals(namespaceId, agentId)).map(
        (approval) => ({
          id: approval.id,
          repositoryRef: approval.binding.repositoryRef,
          profile: approval.binding.profile,
          generation: approval.generation,
          scopeFingerprint: approval.scopeFingerprint,
          approvedBy: approval.approvedBy,
          createdAt: approval.createdAt,
          ...(approval.revokedAt ? { revokedAt: approval.revokedAt } : {}),
          status: approval.revokedAt ? ("removed" as const) : ("active" as const),
        }),
      );
    });
  }

  async function listAgentStandingApprovalScopes(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ) {
    await dependencies.authority.authorize(principalId, "administer", {
      kind: "agent",
      id: agentId,
      namespaceId,
    });
    return dependencies.transactions.read(async (state) => {
      const agent = await state.agents.findAgent(namespaceId, agentId);
      if (!agent) {
        throw new ScopeViolationError("Agent does not belong to the exact Namespace.");
      }
      // TODO: support multiple independently approved bindings when session admission supports them.
      // Without a repository Driver nothing can be approved (finding 2362).
      if (
        usesLiveGitHubPolicy() ||
        agent.repositoryAccess?.repositories.length !== 1 ||
        !repositoryConfigured()
      ) {
        return [];
      }
      const resolved = resolveRepositoryBindings(
        namespaceId,
        repositoryAccessSelections(agent.repositoryAccess),
        "saved",
        selectedStandingRepositoryAdmission(),
      );
      if (resolved === undefined) {
        return [];
      }
      return resolved.resolution.bindings.flatMap((binding) => {
        const scope = eligibleRepositoryApprovalScope(resolved.driver, { namespaceId, binding });
        return scope
          ? [
              {
                repositoryRef: binding.repositoryRef,
                binding,
                scope,
                scopeFingerprint: repositoryApprovalFingerprint({
                  namespaceId,
                  agentId,
                  binding,
                  scope,
                }),
              },
            ]
          : [];
      });
    });
  }

  async function removeAgentStandingApproval(
    principalId: string,
    input: RemoveStandingApprovalInput,
  ): Promise<void> {
    await dependencies.authority.authorize(principalId, "administer", {
      kind: "agent",
      id: input.agentId,
      namespaceId: input.namespaceId,
    });
    await dependencies.transactions.transact(async (state) => {
      await state.namespaces.lockNamespace(input.namespaceId, { includeDeleted: true });
      const agent = await state.agents.lockAgent(input.namespaceId, input.agentId);
      if (!agent) {
        throw new ScopeViolationError("Agent does not belong to the exact Namespace.");
      }
      await holdStandingApprovalAuthority(state, principalId, agent);
      await removeLockedStandingApproval(state, input);
    });
  }

  function resolveRepositorySettings(
    namespaceId: string,
    access: unknown,
    origin: "request" | "saved" = "request",
    review?: RepositoryDraftReview,
  ) {
    if (access === undefined) {
      return {};
    }
    if (!validRepositoryAccess(access)) {
      throw origin === "request"
        ? new RepositoryBindingSelectionError(RepositoryBindingSelectionError.notApproved)
        : new SavedRepositorySelectionError();
    }
    if (usesLiveGitHubPolicy() && (access.githubAppClientId || access.repositories.length)) {
      if (!review || !isDeepStrictEqual(review.access, access)) {
        return staleRepositoryPolicy();
      }
      if (!review.current) {
        return { access: normalizedRepositoryAccess(access) };
      }
    } else if (access.githubInstallationId) {
      return staleRepositoryPolicy();
    }
    const resolved = resolveRepositoryBindings(
      namespaceId,
      repositoryAccessSelections(access),
      origin,
      installationRepositoryAdmission,
      review?.current,
    );
    if (origin === "request" && resolved) {
      validateRepositoryDeliveryProfiles(resolved.resolution.bindings);
    }
    const sourceId = resolved?.resolution.credentialSourceId;
    const accessLevels = access.repositories.map(({ access: level }) => level);
    if (
      (sourceId !== undefined && (access.githubAppClientId || accessLevels.includes(undefined))) ||
      (sourceId === undefined &&
        !access.githubAppClientId &&
        (resolved?.resolution.nativeGit === "v1" ||
          accessLevels.some((level) => level !== undefined)))
    ) {
      throw origin === "request"
        ? new RepositoryBindingSelectionError(
            sourceId === undefined
              ? "Select a GitHub App Client for native Repository access."
              : "Select the credential and access levels approved for the repositories.",
          )
        : new SavedRepositorySelectionError();
    }
    return { access: normalizedRepositoryAccess(access), resolved };
  }

  function repositorySettings(
    namespaceId: string,
    access: unknown,
    origin: "request" | "saved" = "request",
  ): RepositoryAccess | undefined {
    return resolveRepositorySettings(namespaceId, access, origin).access;
  }

  // A provider refusal for a submitted binding is a request error. The same
  // refusal for a saved binding describes a stored-state conflict.
  function resolveRepositoryBindings(
    namespaceId: string,
    bindings: readonly RepositoryBindingRequest[] | undefined,
    origin: "request" | "saved",
    admission?: InstallationRepositoryAdmission,
    live?: LiveRepositoryPolicy,
  ):
    | {
        readonly driver: RepositoryPolicyDriver;
        readonly resolution: RepositoryPolicyResolution;
        readonly unchanged: () => boolean;
      }
    | undefined {
    if (bindings === undefined) {
      return undefined;
    }
    if (!Array.isArray(bindings)) {
      throw new ScopeViolationError(
        "Repository bindings must be an array of repository selections.",
      );
    }
    if (bindings.length === 0) {
      return undefined;
    }
    if (!repositoryConfigured()) {
      throw new RepositoryDriverNotConfiguredError();
    }
    const owner = repositoryPermissionOwner(admission);
    if (owner === undefined) {
      throw new DependencyUnavailableError(
        "The selected repository credential Driver is unavailable.",
      );
    }
    const { driver } = owner;
    let resolution: RepositoryCredentialResolution;
    try {
      const input = immutableCopy({ namespaceId, bindings });
      resolution =
        admission === undefined
          ? driver.resolve(input)
          : (live?.policy ?? admission.policy).resolveBindings(input);
    } catch {
      // Every caller holds the Agent's or Namespace's grant, and the fixed text names no
      // repository or Driver reason, so it is a request or saved-state error, not a scope miss.
      throw origin === "request"
        ? new RepositoryBindingSelectionError(RepositoryBindingSelectionError.notApproved)
        : new SavedRepositorySelectionError();
    }
    if (
      !resolution ||
      !validAdmittedRepositoryBindings(resolution.bindings) ||
      !Number.isSafeInteger(resolution.sessionDurationSeconds) ||
      resolution.sessionDurationSeconds <= 0 ||
      !owner.unchanged()
    ) {
      throw new DependencyUnavailableError(
        "The selected repository credential Driver returned an invalid resolution.",
      );
    }
    const requested = new Map(
      bindings.map((binding) => [binding?.repositoryRef, binding?.profile]),
    );
    if (
      requested.size !== bindings.length ||
      resolution.bindings.length !== bindings.length ||
      resolution.bindings.some((binding) => {
        const backend = dependencies.backends.get(binding.backendId);
        return (
          !requested.has(binding.repositoryRef) ||
          ((requested.get(binding.repositoryRef) !== undefined ||
            isInstallationRepositoryProfile(binding.profile)) &&
            requested.get(binding.repositoryRef) !== binding.profile) ||
          (admission !== undefined && binding.backendId !== admission.backendId) ||
          backend === undefined ||
          !("repo" in backend.drivers) ||
          backend.drivers.repo !== driver.id
        );
      })
    ) {
      throw new DependencyUnavailableError(
        "The repository credential resolution does not match the selected authority.",
      );
    }
    // Agent save and deploy admission both resolve here, so they refuse the same selections.
    if (
      resolution.bindings.length !== 1 &&
      resolution.bindings.some((binding) => isInstallationRepositoryProfile(binding.profile))
    ) {
      throw new RepositoryBindingSelectionError();
    }
    return { driver, resolution: immutableCopy(resolution), unchanged: owner.unchanged };
  }

  function supportsStagedRecipient(compute: ComputeDriver, harness: RevisionHarnessDescriptor) {
    try {
      const sandbox = dependencies.sandboxDriver();
      const owner = dependencies.selectedCredentialDeliveryOwner();
      const proxy = owner.require("credential_proxy");
      return (
        sandbox !== undefined &&
        dependencies.repositoryCredentialAdmission !== undefined &&
        dependencies.supportsStagedRepositoryRecipient?.({ compute, sandbox, proxy, harness }) ===
          true
      );
    } catch {
      return false;
    }
  }

  function stagedRepositoryAuthority(
    namespaceId: string,
    { source, grants: selectedGrants }: StagedRepositorySelection,
    repository: NonNullable<ReturnType<typeof resolveRepositoryBindings>>,
    live?: LiveRepositoryPolicy,
  ) {
    const approve = live?.admit ?? dependencies.repositoryCredentialAdmission;
    if (!approve) {
      return undefined;
    }
    const selection = { namespaceId, source, bindings: repository.resolution.bindings };
    const configured =
      live?.repositoryNetworkPolicyCeiling ?? dependencies.repositoryNetworkPolicyCeiling;
    const projectCeiling = live?.projectCeiling ?? dependencies.stagedRepositoryCeiling;
    const admit = (grants: readonly RepositoryNetworkGrant[]) =>
      approve({ ...selection, grants, ceiling: configured, sandbox: dependencies.sandboxDriver() });
    const approvesAll = (grants: readonly RepositoryNetworkGrant[]) =>
      (admit(grants)?.credentialRequests.length ?? 0) > 0;
    return {
      grants: selectedGrants,
      ceiling: projectCeiling ? projectCeiling({ ...selection, ceiling: configured }) : configured,
      admit,
      authority: projectCeiling
        ? {
            allows: (grant: RepositoryNetworkGrant) => approvesAll([grant]),
            approvesAll,
            unchanged: () =>
              repository.unchanged() &&
              (live?.admit ?? dependencies.repositoryCredentialAdmission) === approve,
          }
        : readGrantAuthority(namespaceId),
    };
  }

  function prepareRepositorySource(
    agent: Pick<Agent, "namespaceId" | "repositoryAccess">,
    live?: LiveRepositoryPolicy,
  ) {
    const access = agent.repositoryAccess;
    if (!access?.repositories.length) {
      return undefined;
    }
    return prepareResolvedRepositorySource(
      agent.namespaceId,
      access,
      resolveRepositoryBindings(
        agent.namespaceId,
        repositoryAccessSelections(access),
        "saved",
        installationRepositoryAdmission,
        live,
      ),
      live,
    );
  }

  function hasRegistryRepositorySource(agent: Pick<Agent, "namespaceId" | "repositoryAccess">) {
    const access = agent.repositoryAccess;
    if (
      access?.githubAppClientId ||
      !access?.repositories.some(({ access: level }) => level !== undefined)
    ) {
      return false;
    }
    const prepared = prepareRepositorySource(agent);
    return prepared !== undefined && "sourceId" in prepared;
  }

  function prepareResolvedRepositorySource(
    namespaceId: string,
    access: RepositoryAccess,
    resolved: ReturnType<typeof resolveRepositoryBindings>,
    live?: LiveRepositoryPolicy,
  ) {
    if (
      access.repositories.length === 0 ||
      (!access.githubAppClientId && resolved?.resolution.credentialSourceId === undefined)
    ) {
      return undefined;
    }
    const prepared =
      resolved?.resolution.nativeGit === "v1" &&
      (live?.prepare ?? dependencies.prepareStagedRepositorySource)?.({
        namespaceId,
        access,
        bindings: resolved.resolution.bindings,
        ceiling:
          live?.repositoryNetworkPolicyCeiling ?? dependencies.repositoryNetworkPolicyCeiling,
      });
    if (
      !prepared ||
      !resolved?.unchanged() ||
      ("sourceId" in prepared
        ? prepared.sourceId !== resolved.resolution.credentialSourceId ||
          access.githubAppClientId !== undefined
        : access.githubAppClientId === undefined ||
          resolved.resolution.credentialSourceId !== undefined)
    ) {
      throw new ResourceStateConflictError(
        "The selected GitHub App and repository access are unavailable. Review the approved repositories and access levels before deploying.",
      );
    }
    return prepared;
  }

  async function validateRepositoryDraftSelection(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    input: unknown,
    options: {
      readonly previous?: RepositoryAccess | undefined;
      readonly review?: RepositoryDraftReview | undefined;
      readonly expected?: string | undefined;
      readonly savedAgent?: Pick<Agent, "id" | "namespaceId" | "servicePrincipalId">;
    },
  ): Promise<RepositoryAccess | undefined> {
    const { previous, review, expected, savedAgent } = options;
    const { access, resolved } = resolveRepositorySettings(namespaceId, input, "request", review);
    if (access) {
      await authorizeAssignment(principalId, previous, access);
    }
    // Compare under the Agent lock after authorization. Another editor may have
    // committed the same removal, so it would no longer look like a strict reduction.
    const current = previous?.assignmentVersion;
    const removesAssignment =
      access !== undefined &&
      previous?.githubInstallationId !== undefined &&
      access.githubInstallationId === undefined;
    if (
      (review !== undefined && review.previousAssignmentVersion !== current) ||
      ((removesAssignment || expected !== undefined) && (!current || expected !== current))
    ) {
      throw new ResourceStateConflictError(
        "The GitHub account assignment changed. Reload the Agent before saving.",
        [{ path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" }],
      );
    }
    if (!access) {
      return undefined;
    }
    const clientId = access.githubAppClientId;
    if (!clientId) {
      const prepared = prepareResolvedRepositorySource(namespaceId, access, resolved);
      if (prepared && "sourceId" in prepared) {
        const source = await state.credentialSources.lockCredentialSource(
          namespaceId,
          prepared.sourceId,
        );
        if (
          source?.type !== "static" ||
          source.tokenServiceInstanceId !== dependencies.tokenServiceInstanceId() ||
          !prepared.resolveGrants(source)?.length
        ) {
          throw new ResourceStateConflictError(
            "The repository token Source is unavailable for this selection.",
          );
        }
        const target = {
          kind: "credential_source" as const,
          namespaceId,
          id: source.id,
        };
        await dependencies.authority.authorize(principalId, "operate", target);
        if (!savedAgent) {
          throw new ResourceStateConflictError(
            "Create the Agent before selecting a repository token Source.",
          );
        }
        await dependencies.authority.authorizeAgentPrincipal(
          principalId,
          savedAgent,
          "operate",
          target,
        );
      }
      return access;
    }
    if (review && !review.current) {
      if (!onlyRemovesRepositories(previous, access)) {
        staleRepositoryPolicy();
      }
      return access;
    }
    const registration = prepareResolvedRepositorySource(
      namespaceId,
      access,
      resolved,
      review?.current,
    );
    if (review?.current) {
      return access;
    }
    await dependencies.validateDeploymentGitHubAppClient(
      namespaceId,
      clientId,
      registration && "scope" in registration ? registration.scope.appId : undefined,
      state,
      access.githubInstallationId,
    );
    return access;
  }

  function admitRepositoryCredentials(
    agent: Readonly<Agent>,
    compute: ComputeDriver,
    harness: RevisionHarnessDescriptor,
    sandboxDriverId: string | undefined,
    admittedAtWallMs: number,
    staged?: StagedRepositorySelection,
    live?: LiveRepositoryPolicy,
  ) {
    const resolved = resolveRepositoryBindings(
      agent.namespaceId,
      repositoryAccessSelections(agent.repositoryAccess),
      "saved",
      installationRepositoryAdmission,
      live,
    );
    if (resolved === undefined) {
      return undefined;
    }
    validateRepositoryDeliveryProfiles(resolved.resolution.bindings);
    let stagedAdmission: ReturnType<StagedRepositoryCredentialAdmission>;
    const stagedPolicy =
      staged && stagedRepositoryAuthority(agent.namespaceId, staged, resolved, live);
    if (staged) {
      if (
        staged.source.namespaceId !== agent.namespaceId ||
        staged.source.state !== "ready" ||
        sandboxDriverId !== dependencies.sandboxDriver()?.id ||
        !supportsStagedRecipient(compute, harness) ||
        resolved.resolution.nativeGit !== "v1"
      ) {
        throw new ResourceStateConflictError("The staged repository recipient is unavailable.");
      }
      if (!live && dependencies.stagedRepositoryCeiling === undefined) {
        assertSelectedRepositoryGrants(staged.grants, resolved.resolution);
      }
      stagedAdmission = stagedPolicy?.admit(staged.grants);
      if (!stagedAdmission?.credentialRequests.length || !resolved.unchanged()) {
        throw new ResourceStateConflictError(
          "The selected Repository Source and repository grants cannot be admitted.",
        );
      }
    } else {
      validateRepositoryTopology(compute, harness, sandboxDriverId);
    }
    const identity = {
      driver: { id: resolved.driver.id, implementation: resolved.driver.implementation },
      bindings: resolved.resolution.bindings,
    };
    const snapshot: RepositoryRevisionState | SourceBackedRepositoryRevisionState =
      staged === undefined
        ? {
            ...identity,
            deadlineWallMs: admittedAtWallMs + resolved.resolution.sessionDurationSeconds * 1000,
          }
        : { ...identity, authorization: "credential_source" };
    if (!validRepositoryRevisionState(snapshot)) {
      throw new DependencyUnavailableError(
        "The selected repository credential Driver returned an invalid admission snapshot.",
      );
    }
    return {
      credentials: immutableCopy(snapshot),
      requiresNetworkPolicy: resolved.resolution.requiresNetworkPolicy,
      stagedAdmission,
      stagedPolicy,
    };
  }

  // Recheck administer after the Namespace and Agent row locks.
  async function holdStandingApprovalAuthority(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Pick<Agent, "id" | "namespaceId">,
  ): Promise<void> {
    await dependencies.holdNamespacePolicyActor(state, principalId);
    await dependencies.authority.authorize(principalId, "administer", {
      kind: "agent",
      id: agent.id,
      namespaceId: agent.namespaceId,
    });
  }

  async function removeLockedStandingApproval(
    state: PlatformUnitOfWork,
    input: RemoveStandingApprovalInput,
  ): Promise<void> {
    const approval = (
      await state.repositorySessions.listStandingApprovals(input.namespaceId, input.agentId)
    ).find((a) => a.id === input.approvalId);
    if (
      !approval ||
      (input.repositoryRef !== undefined && approval.binding.repositoryRef !== input.repositoryRef)
    ) {
      throw new ScopeViolationError(
        "Standing approval does not belong to the exact Agent and binding.",
      );
    }
    if (approval.revokedAt && approval.generation === input.expectedGeneration + 1) {
      return;
    }
    if (approval.revokedAt || approval.generation !== input.expectedGeneration) {
      throw new ResourceStateConflictError("Standing approval changed.");
    }
    await state.repositorySessions.revokeStanding(approval, dependencies.timestamp());
  }

  async function reconcileAgentBindings(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    updated: Readonly<Agent>,
    bindingsChanged: boolean,
    requested: RepositoryStandingApprovalChange | undefined,
  ): Promise<void> {
    const updatedBindings = repositoryAccessSelections(updated.repositoryAccess);
    // Stop intent can be superseded before the active runtime is retired.
    // Removing a finite grant must remain irreversible throughout that interval.
    if (bindingsChanged && usesLiveGitHubPolicy()) {
      await withdrawAgentRepositoryAccess(
        state,
        agent.namespaceId,
        agent.id,
        async (revision, sourceId) =>
          !repositoryAccessAuthorizesStagedRevision(
            updated.repositoryAccess,
            revision,
            await state.credentialSources.findCredentialSource(agent.namespaceId, sourceId),
            undefined,
          ),
        dependencies.timestamp(),
        dependencies.requestAuditId(),
      );
    } else if (bindingsChanged && agent.activeRevisionId) {
      const revision = await state.revisions.findRevision(
        agent.namespaceId,
        agent.id,
        agent.activeRevisionId,
      );
      const admitted = revision?.repositoryCredentials;
      if (revision && admitted && !admitted.standingApprovalId) {
        let shouldWithdraw: boolean;
        if (admitted.authorization === "credential_source") {
          const repositoryBinding = revision.credentialDeployment?.bindings.find(
            ({ consumer }) => consumer.kind === "repository",
          );
          const source = repositoryBinding
            ? await state.credentialSources.findCredentialSource(
                revision.namespaceId,
                repositoryBinding.sourceRef.id,
              )
            : undefined;
          shouldWithdraw = !repositoryAccessAuthorizesStagedRevision(
            updated.repositoryAccess,
            revision,
            source,
            dependencies.resolveStagedRepositoryBinding,
          );
        } else {
          shouldWithdraw = admitted.bindings.some(
            (member) =>
              includesBinding(repositoryAccessSelections(agent.repositoryAccess), member) &&
              !includesBinding(updatedBindings, member),
          );
        }
        if (shouldWithdraw) {
          await state.repositorySessions.withdrawFinite(
            { namespaceId: agent.namespaceId, agentId: agent.id, revisionId: revision.id },
            dependencies.timestamp(),
            dependencies.requestAuditId(),
          );
        }
      }
    }
    const activeApprovals = (
      await state.repositorySessions.listStandingApprovals(agent.namespaceId, agent.id)
    ).filter((a) => !a.revokedAt);
    if (
      activeApprovals.length > 0 &&
      (updatedBindings.length !== 1 ||
        activeApprovals.some((a) => !includesBinding(updatedBindings, a.binding)))
    ) {
      // The caller holds update on the Agent. The text says what
      // blocks without naming it: no approval ID, which only Agent administer reads.
      throw new ResourceStateConflictError(STANDING_APPROVAL_REFUSALS.bindingLocked);
    }
    if (requested !== undefined) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(requested.approvalId)) {
        throw new ScopeViolationError("Invalid standing approval identity.");
      }
      await holdStandingApprovalAuthority(state, principalId, agent);
      if (requested.approved) {
        // TODO: admit independent sessions before enabling approval for multiple bindings.
        if (updatedBindings.length !== 1) {
          throw new ResourceStateConflictError(STANDING_APPROVAL_REFUSALS.oneBinding);
        }
        const selected = updatedBindings.find((b) => b.repositoryRef === requested.repositoryRef);
        // The request's own selections resolved above, so only saved ones can fail here.
        const resolved =
          selected &&
          resolveRepositoryBindings(
            agent.namespaceId,
            [selected],
            "saved",
            selectedStandingRepositoryAdmission(),
          );
        const binding = resolved?.resolution.bindings[0];
        const scope =
          binding &&
          eligibleRepositoryApprovalScope(resolved!.driver, {
            namespaceId: agent.namespaceId,
            binding,
          });
        if (requested.duration !== "until-removed" || !binding || !scope) {
          throw new ResourceStateConflictError(STANDING_APPROVAL_REFUSALS.notPermitted);
        }
        const scopeFingerprint = repositoryApprovalFingerprint({
          namespaceId: agent.namespaceId,
          agentId: agent.id,
          binding,
          scope,
        });
        if (requested.expectedScopeFingerprint !== scopeFingerprint) {
          throw new ResourceStateConflictError(STANDING_APPROVAL_REFUSALS.scopeChanged);
        }
        await state.repositorySessions.approveStanding({
          id: requested.approvalId,
          namespaceId: agent.namespaceId,
          agentId: agent.id,
          binding,
          scope,
          scopeFingerprint,
          approvedBy: principalId,
          createdAt: dependencies.timestamp(),
        });
      } else {
        await removeLockedStandingApproval(state, {
          namespaceId: agent.namespaceId,
          agentId: agent.id,
          approvalId: requested.approvalId,
          expectedGeneration: requested.expectedGeneration,
          repositoryRef: requested.repositoryRef,
        });
      }
    }
  }

  async function applyRepositoryStandingApproval(
    state: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    credentials: RepositoryRevisionState | SourceBackedRepositoryRevisionState | undefined,
  ): Promise<RepositoryRevisionState | SourceBackedRepositoryRevisionState | undefined> {
    if (credentials?.authorization === "credential_source") {
      const approvals = await state.repositorySessions.listStandingApprovals(namespaceId, agentId);
      if (approvals.some((approval) => !approval.revokedAt)) {
        throw new ResourceStateConflictError(
          "Remove this Agent's standing Repository approval before deploying with a Repository Source.",
        );
      }
      return credentials;
    }
    if (credentials?.bindings.length !== 1) {
      const approvals = await state.repositorySessions.listStandingApprovals(namespaceId, agentId);
      if (approvals.some((approval) => !approval.revokedAt)) {
        throw new ResourceStateConflictError(STANDING_APPROVAL_REFUSALS.deployOneBinding);
      }
      return credentials;
    }

    const binding = credentials.bindings[0]!;
    const approval = await state.repositorySessions.findStandingApproval(
      namespaceId,
      agentId,
      binding.repositoryRef,
    );
    if (!approval) {
      return credentials;
    }
    const resolved = resolveRepositoryBindings(
      namespaceId,
      [{ repositoryRef: binding.repositoryRef, profile: binding.profile }],
      "saved",
      installationRepositoryAdmission,
    )!;
    const scope = eligibleRepositoryApprovalScope(resolved.driver, { namespaceId, binding });
    if (
      !scope ||
      !isDeepStrictEqual(resolved.resolution.bindings[0], binding) ||
      !isDeepStrictEqual(approval.binding, binding) ||
      !isDeepStrictEqual(approval.scope, scope)
    ) {
      throw new ResourceStateConflictError(STANDING_APPROVAL_REFUSALS.policyChanged);
    }
    return {
      ...credentials,
      standingApprovalId: approval.id,
      standingApprovalGeneration: approval.generation,
      standingApprovalScopeFingerprint: approval.scopeFingerprint,
    };
  }

  function namespaceRepositoryNetworkPolicyCeiling(
    namespaceId: string,
  ): RepositoryNetworkPolicyCeiling {
    // Only the repository picker can expose installation-relative names.
    const ceiling = dependencies.repositoryNetworkPolicyCeiling.filter(({ repository }) =>
      repository.includes("/"),
    );
    if (ceiling.length === 0) {
      return [];
    }
    try {
      const admission = selectedStandingRepositoryAdmission();
      const owner = admission && repositoryPermissionOwner(admission);
      return delegatedRepositoryCeiling(
        ceiling,
        repositoryGrantAuthority(namespaceId, admission?.policy, owner?.unchanged),
      );
    } catch {
      // Do not advertise repository access if the policy owner is unavailable.
      return [];
    }
  }

  function readGrantAuthority(namespaceId: string, admission = installationRepositoryAdmission) {
    try {
      const owner = admission && repositoryPermissionOwner(admission);
      return repositoryGrantAuthority(namespaceId, owner?.admission?.policy, owner?.unchanged);
    } catch {
      return undefined;
    }
  }

  return {
    prepareRepositorySource,
    hasRegistryRepositorySource,
    validateRepositoryDraftSelection,
    namespaceRepositoryNetworkPolicyCeiling,
    bindInstallation,
    hasBuiltInRepositoryPolicy,
    builtInBackendDriver,
    listRepositoryOptions,
    livePolicy: () => installationRepositoryAdmission?.live,
    usesLiveGitHubPolicy,
    reviewRepositoryDraft,
    reviewRepositoryAccess,
    lockLiveReview,
    listAgentStandingApprovals,
    listAgentStandingApprovalScopes,
    removeAgentStandingApproval,
    repositorySettings,
    admitRepositoryCredentials,
    reconcileAgentBindings,
    applyRepositoryStandingApproval,
  };
}
