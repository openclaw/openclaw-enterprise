import type { GitHubAppIntegration } from "./ports/github-app.ts";
import { discoverGitHubRepositories, requireLiveClient } from "./github-discovery.ts";
import { GIT_SOURCE_GRACE_MS } from "./ports/credential-sources.ts";
import { driverOperation } from "./driver-operation.ts";
import type { IAMPolicyOperations } from "./iam-policy-operations.ts";
import {
  isSourceProviderPresetId,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  type AuditEvent,
  type CredentialSource,
  type EgressRef,
  type CredentialService,
  type StaticCredentialSource,
  type CredentialSourceMetadata,
  type CredentialSourceReference,
  type GitHubAppInstallationCredentialSource,
  type Namespace,
  type PluginDriver,
  type SourceProviderPresetId,
  type GitHubAppRepositorySelection,
  type StaticSourceRegistrationInput,
  type SourceRegistrationInput,
  type SourceUpdate,
  type SecretDriver,
  type CredentialServiceDriver,
} from "@openclaw-enterprise/contracts";
import { isNonEmptyString } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import {
  PROTECTED_SOURCE_TIMEOUT_MS,
  type CredentialSourceDrivers,
} from "./credential-source-drivers.ts";
import {
  credentialSourceMetadata,
  githubAppCredentialSourceMetadata,
  credentialSourceRef,
  isManagedCredentialServiceSource,
} from "./credential-source-metadata.ts";
import {
  AuthorizationDeniedError,
  CredentialSourceConfigError,
  CredentialDeliveryFailedError,
  CredentialWithdrawalInProgressError,
  DependencyUnavailableError,
  DriverSelectionError,
  NamespaceNotReadyError,
  PostgresCommitOutcomeUnknownError,
  ResourceStateConflictError,
  RetryLaterError,
  ScopeViolationError,
} from "./errors.ts";
import {
  accessBindingsTargeting,
  removedAccessBinding,
  type RemovedAccessBinding,
} from "./iam-policy-cleanup.ts";
import {
  gitHubSelectionPermission,
  staleRepositoryPolicy,
  type LoadRepositoryPolicy,
} from "./live-repository-policy.ts";
import { selectedPluginBindings } from "./plugin-credential-bindings.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { CredentialServiceInstance } from "./ports/credential-service.ts";
import { exactNamespace, lockNamespace, namespaceIdentity } from "./resource-scope.ts";

type CreateStaticCredentialSourceInput = Omit<
  StaticSourceRegistrationInput,
  "namespaceId" | "config"
> & {
  readonly providerPreset?: string;
  readonly connectionTemplateId?: string;
};

interface CreateGitHubAppSourceInput {
  readonly type: "github-app-installation";
  readonly name: string;
  readonly credentialClientId: string;
  readonly installationId?: string;
  readonly repositoryRefs: readonly string[];
}

export type CreateManagedCredentialSourceInput =
  CreateStaticCredentialSourceInput | CreateGitHubAppSourceInput;

export interface DeploymentGitHubAppSource {
  readonly credentialClientId: string;
  readonly scope: GitHubAppRepositorySelection;
  readonly policyVersion?: string;
  readonly matches: (source: Readonly<GitHubAppInstallationCredentialSource>) => boolean;
}

export type UpdateManagedCredentialSourceInput =
  | (SourceUpdate & { readonly providerPreset?: string | null })
  | {
      readonly providerPreset: string | null;
      readonly secret?: never;
      readonly lifecycleConfig?: never;
    };

function assertManagedSourceLifecycleSettings(settings: Readonly<Record<string, string>>): void {
  if (Object.hasOwn(settings, SOURCE_PROVIDER_PRESET_CONFIG_KEY)) {
    throw new ScopeViolationError("Provider preset approval is not a lifecycle setting.");
  }
}

function assertSourceProviderPreset(value: unknown): asserts value is SourceProviderPresetId {
  if (!isSourceProviderPresetId(value)) {
    throw new CredentialSourceConfigError(
      SOURCE_PROVIDER_PRESET_CONFIG_KEY,
      "Choose an approved credential source provider preset.",
    );
  }
}

function managedSourceConfig(
  source: Readonly<StaticCredentialSource>,
  input: UpdateManagedCredentialSourceInput,
): Readonly<Record<string, string>> {
  const config = { ...source.config };
  if (input.providerPreset === null) {
    delete config[SOURCE_PROVIDER_PRESET_CONFIG_KEY];
  } else if (input.providerPreset !== undefined) {
    config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] = input.providerPreset;
  }
  return config;
}

interface ManagedCredentialSourceDependencies {
  readonly liveRepositoryPolicy: () => LoadRepositoryPolicy | undefined;
  readonly installationId: string;
  readonly transactions: Pick<
    ControllerTransactions,
    "read" | "transact" | "requireIndependentMutation"
  >;
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "authorizationDecision" | "holdAuthority"
  >;
  readonly iamPolicy: Pick<IAMPolicyOperations, "bindCreator">;
  readonly sourceDrivers: Pick<CredentialSourceDrivers, "credentialSourceOwner">;
  readonly preparedIssuer: (ref: EgressRef) => NonNullable<ReturnType<CredentialService["issuer"]>>;
  readonly clock: () => Date;
  readonly selectedCredentialServiceDriver: () => CredentialServiceDriver;
  readonly secretDriver: (driverId: string) => SecretDriver;
  readonly pluginDrivers: () => readonly PluginDriver[];
  readonly retireDelivery: (
    namespace: Readonly<Namespace>,
    source: CredentialSourceReference,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly credentialServiceTimeoutMs: number;
}

export function createManagedCredentialSources(dependencies: ManagedCredentialSourceDependencies) {
  let credentialServiceInstance: Readonly<CredentialServiceInstance> | undefined;

  let github: { owner: CredentialServiceDriver; integration: GitHubAppIntegration } | undefined;

  function bindGitHubApp(owner: CredentialServiceDriver, integration: GitHubAppIntegration) {
    github = { owner, integration };
  }

  function githubApp(instanceId?: string) {
    if (!github || github.owner !== ownedCredentialServiceDriver(instanceId)) {
      throw new DependencyUnavailableError("The GitHub App integration is unavailable.");
    }
    return github.integration;
  }

  function githubOptions() {
    const app = github?.owner.clientScopes["github-app"] ? githubApp() : undefined;
    const live = dependencies.liveRepositoryPolicy() !== undefined;
    return {
      githubDiscovery: live ? app?.limits : undefined,
      githubAppRegistration: live ? undefined : app?.configured?.registration,
    };
  }

  async function verifyGitHubMembership(
    clientId: string,
    installationId: string,
    signal: AbortSignal,
    actorId: string,
    beforeRead: (state: PlatformUnitOfWork) => Promise<void>,
  ): Promise<ReadonlyMap<string, string>> {
    // Commit confirmed losses even when the initiating operation is refused.
    dependencies.transactions.requireIndependentMutation("GitHub discovery");
    const discovered = await dependencies.transactions.transact(
      async (state) => {
        const client = await state.credentialClients.lockForGitHubReview(clientId);
        requireLiveClient(client);
        await beforeRead(state);
        return discoverGitHubRepositories(
          state,
          client,
          installationId,
          githubApp,
          signal,
          actorId,
        );
      },
      { readCommitted: true },
    );
    if (discovered instanceof Error) {
      throw discovered;
    }
    return discovered.paths;
  }

  async function activateCredentialServiceInstance(
    driverId: string,
    storeIdentity: string,
  ): Promise<string> {
    if (!isNonEmptyString(driverId) || !isNonEmptyString(storeIdentity)) {
      throw new DriverSelectionError("The CredentialService store identity is unavailable.");
    }
    const selected = await dependencies.transactions.transact((state) =>
      state.installations.selectCredentialServiceInstance({
        id: crypto.randomUUID(),
        driverId,
        storeIdentity,
      }),
    );
    credentialServiceInstance = selected;
    github = undefined;
    return selected.id;
  }

  function currentCredentialServiceInstanceId(): string {
    if (!credentialServiceInstance) {
      throw new DependencyUnavailableError("The selected CredentialService store is unavailable.");
    }
    return credentialServiceInstance.id;
  }

  function ownedCredentialServiceDriver(instanceId?: string): CredentialServiceDriver {
    let owner: CredentialServiceDriver;
    try {
      owner = dependencies.selectedCredentialServiceDriver();
    } catch {
      throw new DependencyUnavailableError("The selected CredentialService Driver is unavailable.");
    }
    const instance = credentialServiceInstance;
    if (
      !instance ||
      owner.id !== instance.driverId ||
      (instanceId !== undefined && instance.id !== instanceId)
    ) {
      throw new DependencyUnavailableError(
        "The selected CredentialService instance does not own this registration.",
      );
    }
    return owner;
  }

  // Manual creation has no Agent draft. Resolve the caller's choices under
  // the same Client lock used to check GitHub and retain that policy version.
  async function reviewManualGitHubScope(
    principalId: string,
    collection: CredentialSourceReference,
    input: CreateGitHubAppSourceInput,
  ) {
    const { namespaceId } = collection;
    const { credentialClientId, installationId, repositoryRefs } = input;
    const load = dependencies.liveRepositoryPolicy();
    if (!load) {
      const configured = githubApp().configured;
      if (installationId || !configured) {
        staleRepositoryPolicy();
      }
      return { scope: configured.resolveScope(namespaceId, repositoryRefs) };
    }
    if (!installationId) {
      staleRepositoryPolicy();
    }
    let reviewed: { scope: GitHubAppRepositorySelection; policyVersion: string } | undefined;
    const current = await verifyGitHubMembership(
      credentialClientId,
      installationId,
      AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
      principalId,
      async (state) => {
        await dependencies.authority.authorize(principalId, "create", collection);
        const policy = await load(state, namespaceId, credentialClientId, installationId);
        if (!policy || (await exactNamespace(state, namespaceId)).status !== "ready") {
          staleRepositoryPolicy();
        }
        const permissions = new Set<string>();
        for (const id of repositoryRefs) {
          const option = policy.options.get(id);
          if (!option) {
            staleRepositoryPolicy();
          }
          permissions.add(gitHubSelectionPermission(option));
        }
        if (permissions.size !== 1) {
          throw new ResourceStateConflictError(
            "Select repositories with the same permissions for one GitHub Source.",
          );
        }
        reviewed = { scope: policy.resolveScope(repositoryRefs), policyVersion: policy.version };
      },
    );
    if (
      !reviewed ||
      reviewed.scope.repositories.some(
        ({ repositoryId, repository }) => !repositoryId || current.get(repositoryId) !== repository,
      )
    ) {
      staleRepositoryPolicy();
    }
    await dependencies.authority.authorize(principalId, "create", collection);
    return reviewed;
  }

  async function enrollManagedCredentialSource(
    principalId: string,
    namespaceId: string,
    input:
      | CreateManagedCredentialSourceInput
      | (DeploymentGitHubAppSource & {
          readonly type: "deployment";
          readonly name: string;
        }),
    audit: (resource: CredentialSourceReference, phase?: "registration_started") => AuditEvent,
  ): Promise<Readonly<CredentialSourceMetadata>> {
    dependencies.transactions.requireIndependentMutation("Credential source creation");
    namespaceIdentity(namespaceId);
    const collection: CredentialSourceReference = {
      kind: "credential_source",
      id: namespaceId,
      namespaceId,
    };
    const staticInput = input.type === "static" ? input : undefined;
    const owner = await dependencies.transactions.transact(async (state) => {
      await dependencies.authority.holdAuthority(state);
      await dependencies.authority.authorize(principalId, "create", collection);
      const namespace = await lockNamespace(state, namespaceId);
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      if (staticInput) {
        assertManagedSourceLifecycleSettings(staticInput.lifecycleConfig.settings);
        if (
          staticInput.providerPreset !== undefined &&
          !isSourceProviderPresetId(staticInput.providerPreset)
        ) {
          throw new CredentialSourceConfigError(
            SOURCE_PROVIDER_PRESET_CONFIG_KEY,
            "Choose an approved credential source provider preset.",
          );
        }
      }
      if (
        staticInput?.connectionTemplateId !== undefined &&
        staticInput.providerPreset !== undefined
      ) {
        throw new ResourceStateConflictError(
          "A Connection Template Source cannot use a model provider preset.",
        );
      }
      if (staticInput?.connectionTemplateId !== undefined) {
        const template = await state.connectionTemplates.findConnectionTemplate(
          staticInput.connectionTemplateId,
        );
        if (
          !template ||
          (template.namespaceId !== undefined && template.namespaceId !== namespaceId)
        ) {
          throw new ScopeViolationError(
            "The Connection Template is unavailable in this Namespace.",
          );
        }
        if (template.current.mode !== "static") {
          throw new ResourceStateConflictError("Choose an approved Static Template.");
        }
      }
      const owner = ownedCredentialServiceDriver();
      await state.audit.append(audit(collection, "registration_started"));
      return owner;
    });
    const providerPreset = staticInput?.providerPreset;
    const config =
      providerPreset === undefined ? {} : { [SOURCE_PROVIDER_PRESET_CONFIG_KEY]: providerPreset };
    let registration: SourceRegistrationInput;
    if (input.type === "static") {
      registration = {
        type: "static",
        namespaceId,
        name: input.name,
        ...(input.connectionTemplateId === undefined
          ? {}
          : { connectionTemplateId: input.connectionTemplateId }),
        lifecycleConfig: input.lifecycleConfig,
        secret: input.secret,
        config,
      };
    } else {
      const approved =
        input.type === "deployment"
          ? {
              scope: input.scope,
              ...(input.policyVersion && { policyVersion: input.policyVersion }),
            }
          : await reviewManualGitHubScope(principalId, collection, input);
      registration = {
        type: "github-app-installation",
        name: input.name,
        credentialClientId: input.credentialClientId,
        namespaceId,
        ...approved,
        deployment: input.type === "deployment",
      };
    }
    const created = await driverOperation(
      () =>
        owner.createSource(
          registration,
          AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
        ),
      "CredentialService",
      { preserveCommitOutcome: registration.type === "github-app-installation" },
    ).catch((error: unknown) => {
      if (
        registration.type === "github-app-installation" &&
        error instanceof DependencyUnavailableError &&
        !(error instanceof PostgresCommitOutcomeUnknownError)
      ) {
        throw new RetryLaterError("githubRepositoryEnrollment");
      }
      throw error;
    });
    if (
      !isManagedCredentialServiceSource(created) ||
      created.namespaceId !== namespaceId ||
      created.credentialServiceInstanceId !== currentCredentialServiceInstanceId() ||
      created.state !== "ready" ||
      created.name !== input.name
    ) {
      throw new ResourceStateConflictError(
        "The CredentialService returned an invalid credential source.",
      );
    }
    let metadata: CredentialSourceMetadata;
    if (
      registration.type === "static" &&
      created.type === "static" &&
      created.connectionTemplateId === registration.connectionTemplateId &&
      JSON.stringify(created.config) === JSON.stringify(config)
    ) {
      metadata = credentialSourceMetadata(created);
    } else if (
      registration.type === "github-app-installation" &&
      created.type === "github-app-installation" &&
      created.credentialClientId === registration.credentialClientId
    ) {
      if (input.type === "deployment" && !input.matches(created)) {
        const ref = credentialSourceRef(created);
        await dependencies.transactions
          .transact(async (state) => {
            await lockNamespace(state, namespaceId);
            const locked = await state.credentialSources.lockCredentialSource(
              namespaceId,
              created.id,
            );
            if (
              isManagedCredentialServiceSource(locked) &&
              locked.state === "ready" &&
              !(await state.credentialSources.findBlockingReference(namespaceId, locked.id))
            ) {
              await state.credentialSources.markCredentialSourceDeleting(namespaceId, locked.id);
            }
          })
          .catch(() => undefined);
        await owner
          .removeSource(
            { sourceRef: ref, credentialServiceInstanceId: created.credentialServiceInstanceId },
            AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
          )
          .catch(() => undefined);
        throw new ResourceStateConflictError(
          "The approved GitHub installation does not cover the saved repository access. Review the selected App and repositories.",
        );
      }
      metadata = githubAppCredentialSourceMetadata(created);
    } else {
      throw new ResourceStateConflictError(
        "The CredentialService returned an invalid credential source.",
      );
    }
    return dependencies.transactions.transact(async (state) => {
      const ref = credentialSourceRef(created);
      await dependencies.iamPolicy.bindCreator(state, principalId, ref);
      const completed = audit(ref);
      await state.audit.append(
        providerPreset === undefined
          ? completed
          : {
              ...completed,
              details: { ...completed.details, providerPreset },
            },
      );
      return metadata;
    });
  }

  async function createManagedCredentialSource(
    principalId: string,
    namespaceId: string,
    input: CreateManagedCredentialSourceInput,
    audit: (resource: CredentialSourceReference, phase?: "registration_started") => AuditEvent,
  ): Promise<Readonly<CredentialSourceMetadata>> {
    return enrollManagedCredentialSource(principalId, namespaceId, input, audit);
  }

  async function validateDeploymentGitHubAppClient(
    namespaceId: string,
    clientId: string,
    appId: string | undefined,
    draftState?: PlatformUnitOfWork,
    installationId?: string,
  ): Promise<void> {
    const client = draftState
      ? await draftState.credentialClients.lock(clientId)
      : await dependencies.transactions.read((state) => state.credentialClients.find(clientId));
    const registration = githubApp().configured?.registration;
    const unavailable =
      "Select a GitHub App Client available in this Namespace for the approved installation and selected CredentialService.";
    if (
      client?.kind !== "github-app" ||
      (appId !== undefined && client.appId !== appId) ||
      (client.namespaceId !== undefined && client.namespaceId !== namespaceId) ||
      client.credentialServiceInstanceId !== currentCredentialServiceInstanceId()
    ) {
      throw new ResourceStateConflictError(unavailable);
    }
    if (dependencies.liveRepositoryPolicy()) {
      const approved = client.installations?.find((i) => i.installationId === installationId);
      if (!approved || approved.suspended || !client.allowedTokenUrls.includes(approved.tokenUrl)) {
        throw new ResourceStateConflictError(unavailable);
      }
      return;
    }
    if (client.installations || !registration || client.appId !== registration.appId) {
      throw new ResourceStateConflictError(unavailable);
    }
    // A Client saved without this token URL is never trusted with it.
    if (!client.allowedTokenUrls.includes(registration.tokenUrl)) {
      throw new ResourceStateConflictError(
        "The selected GitHub App Client is not approved for the configured installation token URL. Register the GitHub App Client again and select the new Client on the Agent.",
      );
    }
  }

  async function prepareDeploymentGitHubAppSource(
    principalId: string,
    namespaceId: string,
    input: DeploymentGitHubAppSource,
  ): Promise<string> {
    const instanceId = currentCredentialServiceInstanceId();
    await validateDeploymentGitHubAppClient(
      namespaceId,
      input.credentialClientId,
      input.scope.appId,
      undefined,
      input.scope.installationId,
    );
    const eligibleSources = await dependencies.transactions.read(async (state) =>
      (await state.credentialSources.listCredentialSources(namespaceId)).filter(
        (source) =>
          isManagedCredentialServiceSource(source) &&
          source.type === "github-app-installation" &&
          source.state === "ready" &&
          source.credentialServiceInstanceId === instanceId &&
          source.credentialClientId === input.credentialClientId &&
          source.scope.appId === input.scope.appId &&
          source.scope.installationId === input.scope.installationId &&
          input.matches(source),
      ),
    );
    for (const source of eligibleSources) {
      const { decision } = await dependencies.authority.authorizationDecision(
        principalId,
        "operate",
        credentialSourceRef(source),
      );
      if (decision.allowed) {
        // Admission commits the revision in a later transaction. Give it time
        // to establish the first reference, even when reusing an idle Source.
        const reserved = await dependencies.transactions.transact(async (state) => {
          await lockNamespace(state, namespaceId);
          const current = await state.credentialSources.lockCredentialSource(
            namespaceId,
            source.id,
          );
          if (current?.state !== "ready") {
            return false;
          }
          await state.credentialSources.deferGitSourceCleanup(
            namespaceId,
            source.id,
            new Date(Date.now() + GIT_SOURCE_GRACE_MS).toISOString(),
          );
          return true;
        });
        if (reserved) {
          return source.id;
        }
      }
    }
    const source = await enrollManagedCredentialSource(
      principalId,
      namespaceId,
      {
        ...input,
        type: "deployment",
        name: `GitHub repository access ${crypto.randomUUID()}`,
      },
      (resource, phase) => ({
        id: `aud_${crypto.randomUUID()}`,
        installationId: dependencies.installationId,
        namespaceId,
        occurredAt: dependencies.clock().toISOString(),
        kind: "mutation",
        actorId: principalId,
        source: "occ",
        action: "openclaw.credential_sources.create",
        resource,
        outcome: "success",
        ...(phase === undefined ? {} : { details: { phase } }),
      }),
    );
    return source.id;
  }

  async function updateManagedCredentialSource(
    principalId: string,
    ref: { readonly namespaceId: string; readonly credentialSourceId: string },
    input: UpdateManagedCredentialSourceInput,
    audit: (resource: CredentialSourceReference, phase?: "update_started") => AuditEvent,
    failureAudit: (reasonCode: string) => AuditEvent,
  ): Promise<Readonly<CredentialSourceMetadata>> {
    dependencies.transactions.requireIndependentMutation("Credential source update");
    namespaceIdentity(ref.namespaceId);
    const resource: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId: ref.namespaceId,
      id: ref.credentialSourceId,
    };
    const changesCredential = input.secret !== undefined || input.lifecycleConfig !== undefined;
    const authorize = async (state: PlatformUnitOfWork) => {
      await dependencies.authority.holdAuthority(state);
      await dependencies.authority.authorize(principalId, "update", resource);
      const namespace = await lockNamespace(state, ref.namespaceId);
      const source = await state.credentialSources.lockCredentialSource(
        ref.namespaceId,
        ref.credentialSourceId,
      );
      if (!source) {
        throw new ScopeViolationError(
          "The credential source does not belong to the exact Namespace.",
        );
      }
      if (
        await state.serviceAccounts.findServiceAccountByCredentialSource(ref.namespaceId, source.id)
      ) {
        throw new ResourceStateConflictError(
          "An issued ServiceAccount credential cannot be replaced through Source update.",
        );
      }
      if (!isManagedCredentialServiceSource(source)) {
        throw new ResourceStateConflictError(
          "The update does not match the credential source owner.",
        );
      }
      if (source.type !== "static") {
        throw new ResourceStateConflictError("Only a static Source can be updated.");
      }
      if (input.providerPreset !== undefined && input.providerPreset !== null) {
        assertSourceProviderPreset(input.providerPreset);
      }
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      if (input.lifecycleConfig !== undefined) {
        assertManagedSourceLifecycleSettings(input.lifecycleConfig.settings);
      }
      if (!changesCredential && input.providerPreset === undefined) {
        throw new ScopeViolationError(
          "A source update requires a provider preset or owner update.",
        );
      }
      if (source.state !== "ready") {
        throw new ResourceStateConflictError(
          "This credential source cannot be updated through the selected CredentialService.",
        );
      }
      if (
        input.providerPreset !== undefined &&
        input.providerPreset !== null &&
        source.connectionTemplateId !== undefined
      ) {
        throw new ResourceStateConflictError(
          "A Connection Template Source cannot use a model provider preset.",
        );
      }
      const presetChanges =
        input.providerPreset !== undefined &&
        (input.providerPreset ?? undefined) !== source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY];
      if (presetChanges && changesCredential) {
        throw new ResourceStateConflictError(
          "Change the provider preset separately from credential material or lifecycle settings.",
        );
      }
      if (
        presetChanges &&
        (await state.credentialSources.hasReferences(ref.namespaceId, source.id))
      ) {
        throw new ResourceStateConflictError("Provider preset changes require an unbound source.");
      }
      return source;
    };
    const metadata = (source: Readonly<CredentialSource>) => {
      if (source.type !== "static") {
        throw new ResourceStateConflictError("The credential source type changed during update.");
      }
      return credentialSourceMetadata(source);
    };
    const completedAudit = () => {
      const completed = audit(resource);
      return input.providerPreset === undefined
        ? completed
        : {
            ...completed,
            details: { ...completed.details, providerPreset: input.providerPreset },
          };
    };
    if (!changesCredential) {
      return dependencies.transactions.transact(async (state) => {
        const source = await authorize(state);
        const updated = await state.credentialSources.updateCredentialSourceConfig(
          ref.namespaceId,
          source.id,
          managedSourceConfig(source, input),
        );
        if (!isManagedCredentialServiceSource(updated) || updated.type !== "static") {
          throw new ResourceStateConflictError("The credential source changed during update.");
        }
        await state.audit.append(completedAudit());
        return metadata(updated);
      });
    }
    const { source, owner } = await dependencies.transactions.transact(async (state) => {
      const source = await authorize(state);
      const owner = ownedCredentialServiceDriver(source.credentialServiceInstanceId);
      await state.audit.append(audit(resource, "update_started"));
      return { source, owner };
    });
    let update: SourceUpdate;
    if (input.secret !== undefined) {
      update = {
        secret: input.secret,
        ...(input.lifecycleConfig === undefined ? {} : { lifecycleConfig: input.lifecycleConfig }),
      };
    } else if (input.lifecycleConfig !== undefined) {
      update = { lifecycleConfig: input.lifecycleConfig };
    } else {
      throw new ScopeViolationError(
        "A credential update requires credential material or lifecycle settings.",
      );
    }
    try {
      const updated = await driverOperation(
        () =>
          owner.updateSource(
            {
              sourceRef: resource,
              credentialServiceInstanceId: source.credentialServiceInstanceId,
            },
            update,
            AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
          ),
        "CredentialService",
      );
      if (
        !isManagedCredentialServiceSource(updated) ||
        updated.id !== source.id ||
        updated.namespaceId !== source.namespaceId ||
        updated.credentialServiceInstanceId !== source.credentialServiceInstanceId
      ) {
        throw new ResourceStateConflictError(
          "The CredentialService returned an invalid credential source.",
        );
      }
      return dependencies.transactions.transact(async (state) => {
        await state.audit.append(completedAudit());
        return metadata(updated);
      });
    } catch (error) {
      try {
        await dependencies.transactions.transact(async (state) => {
          if (error instanceof CredentialDeliveryFailedError) {
            await state.audit.append(completedAudit());
          }
          await state.audit.append(
            failureAudit(
              error instanceof CredentialDeliveryFailedError
                ? "CREDENTIAL_DELIVERY_FAILED"
                : "CREDENTIAL_SOURCE_UPDATE_FAILED",
            ),
          );
        });
      } catch {
        // Preserve the original failure when audit storage is unavailable.
      }
      throw error;
    }
  }

  async function retireSourceDelivery(
    namespace: Readonly<Namespace>,
    source: Readonly<CredentialSource>,
  ): Promise<void> {
    try {
      await dependencies.retireDelivery(
        namespace,
        credentialSourceRef(source),
        AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
      );
    } catch {
      throw new DependencyUnavailableError("Credential delivery retirement is unconfirmed.");
    }
  }

  /** Finish a recorded OAuth revocation. Agent references can retain the Source row. */
  async function finishOAuthRevocation(
    namespaceId: string,
    sourceId: string,
  ): Promise<
    | {
        readonly requestedBy: string;
        readonly deleted: boolean;
        readonly removedAccessBindings: readonly RemovedAccessBinding[];
      }
    | undefined
  > {
    const pending = await dependencies.transactions.transact(async (state) => {
      const namespace = await lockNamespace(state, namespaceId);
      const source = await state.credentialSources.lockCredentialSource(namespaceId, sourceId);
      if (
        !isManagedCredentialServiceSource(source) ||
        source.type !== "oauth2-refresh-token" ||
        source.consent.revocationRequestedBy === undefined
      ) {
        return undefined;
      }
      if (source.state !== "deleting") {
        throw new ResourceStateConflictError("The OAuth Source has no pending retirement.");
      }
      return { namespace, source, requestedBy: source.consent.revocationRequestedBy };
    });
    if (!pending) {
      return undefined;
    }
    const owner = ownedCredentialServiceDriver(pending.source.credentialServiceInstanceId);
    if (pending.source.consent.revokedAt === undefined) {
      await retireSourceDelivery(pending.namespace, pending.source);
    }
    const removed = await driverOperation(
      () =>
        owner.removeSource(
          {
            sourceRef: credentialSourceRef(pending.source),
            credentialServiceInstanceId: pending.source.credentialServiceInstanceId,
          },
          AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
        ),
      "CredentialService",
    );
    const current = await dependencies.transactions.read((state) =>
      state.credentialSources.findCredentialSource(namespaceId, sourceId),
    );
    return {
      requestedBy: pending.requestedBy,
      deleted: current === undefined,
      removedAccessBindings: removed.map(removedAccessBinding),
    };
  }

  async function savedPluginsReferenceSource(
    state: PlatformUnitOfWork,
    namespaceId: string,
    sourceId: string,
  ): Promise<boolean> {
    const agents = await state.agents.listAgents(namespaceId);
    return agents.some(({ plugins, pluginDriver }) => {
      if (!plugins || Object.keys(plugins).length === 0) {
        return false;
      }
      const driver = dependencies
        .pluginDrivers()
        .find(
          ({ id, implementation }) =>
            id === pluginDriver?.id && implementation === pluginDriver.implementation,
        );
      if (driver && !driver.credentials) {
        return false;
      }
      if (typeof driver?.credentials?.selectedBindings !== "function") {
        if (Object.values(plugins).some((selection) => selection.driverPolicy !== undefined)) {
          throw new DependencyUnavailableError(
            "The saved Plugin Driver cannot report its credential selections.",
          );
        }
        return false;
      }
      return selectedPluginBindings(driver, plugins).some(
        (binding) => binding.sourceId === sourceId,
      );
    });
  }

  async function deleteCredentialSource(
    principalId: string,
    namespaceId: string,
    credentialSourceId: string,
    audit?: (
      removedAccessBindings: readonly RemovedAccessBinding[],
      phase?: "retirement_started",
    ) => AuditEvent,
  ): Promise<void> {
    dependencies.transactions.requireIndependentMutation("Credential source deletion");
    namespaceIdentity(namespaceId);
    const resource: CredentialSourceReference = {
      kind: "credential_source",
      id: credentialSourceId,
      namespaceId,
    };
    let deleteDenial: AuthorizationDeniedError | undefined;
    try {
      await dependencies.authority.authorize(principalId, "delete", resource);
    } catch (error) {
      if (
        !(error instanceof AuthorizationDeniedError) ||
        Object.getPrototypeOf(error) !== AuthorizationDeniedError.prototype
      ) {
        throw error;
      }
      deleteDenial = error;
      const read = await dependencies.authority.authorizationDecision(
        principalId,
        "read",
        resource,
      );
      if (!read.decision.allowed) {
        throw deleteDenial;
      }
      const operate = await dependencies.authority.authorizationDecision(
        principalId,
        "operate",
        resource,
      );
      if (!operate.decision.allowed) {
        throw deleteDenial;
      }
    }
    const { namespace, source } = await dependencies.transactions.transact(async (state) => {
      const namespace = await lockNamespace(state, namespaceId);
      if (deleteDenial === undefined) {
        await dependencies.authority.authorize(principalId, "delete", resource);
      }
      const source = await state.credentialSources.lockCredentialSource(
        namespaceId,
        credentialSourceId,
      );
      if (
        deleteDenial !== undefined &&
        (!isManagedCredentialServiceSource(source) ||
          source.type !== "oauth2-refresh-token" ||
          source.consent.ownerPrincipalId !== principalId)
      ) {
        throw deleteDenial;
      }
      if (!source) {
        throw new ScopeViolationError(
          "The credential source does not belong to the exact Namespace.",
        );
      }
      if (
        await state.serviceAccounts.findServiceAccountByCredentialSource(namespaceId, source.id)
      ) {
        throw new ResourceStateConflictError(
          "Delete the owning ServiceAccount to revoke this issued credential.",
        );
      }
      if (!isManagedCredentialServiceSource(source)) {
        if (source.ownerCapability !== "credential_proxy" || source.egress === undefined) {
          throw new ResourceStateConflictError("Re-enroll this credential with CredentialService.");
        }
        dependencies.sourceDrivers.credentialSourceOwner(source);
        const blocking = await state.credentialSources.findBlockingReference(
          namespaceId,
          source.id,
        );
        if (blocking === "reference") {
          throw new ResourceStateConflictError(
            "An Agent, active revision, pending deployment, or provisioning request still references the credential source. Wait for provisioning to finish, or delete those Agents or deploy them without it, first.",
          );
        }
        if (blocking === "withdrawal_work") {
          throw new CredentialWithdrawalInProgressError();
        }
        const deleting =
          source.state === "deleting"
            ? source
            : await state.credentialSources.markCredentialSourceDeleting(namespaceId, source.id);
        if (!deleting || isManagedCredentialServiceSource(deleting)) {
          throw new ResourceStateConflictError("The credential source changed during deletion.");
        }
        return {
          namespace,
          source: deleting,
        };
      }
      if (!audit) {
        throw new ResourceStateConflictError("Source retirement requires audit evidence.");
      }
      ownedCredentialServiceDriver(source.credentialServiceInstanceId);
      const blocking = await state.credentialSources.findBlockingReference(namespaceId, source.id);
      if (blocking === "reference") {
        throw new ResourceStateConflictError(
          "A Configuration, Agent, active revision, pending deployment, or provisioning request still references the credential source.",
        );
      }
      if (blocking === "withdrawal_work") {
        throw new CredentialWithdrawalInProgressError();
      }
      if (
        source.connectionTemplateId !== undefined &&
        (await savedPluginsReferenceSource(state, namespaceId, source.id))
      ) {
        throw new ResourceStateConflictError(
          "A Configuration, Agent, active revision, pending deployment, or provisioning request still references the credential source.",
        );
      }
      const deleting =
        source.state === "deleting"
          ? source
          : await state.credentialSources.markCredentialSourceDeleting(namespaceId, source.id);
      if (!isManagedCredentialServiceSource(deleting)) {
        throw new ResourceStateConflictError("The Source changed during retirement.");
      }
      if (
        source.type === "oauth2-refresh-token" &&
        source.consent.revocationRequestedBy === undefined
      ) {
        await state.credentialSources.requestOAuthRevocation(namespaceId, source.id, principalId);
      }
      await state.audit.append(audit([], "retirement_started"));
      return { namespace, source: deleting };
    });
    if (!isManagedCredentialServiceSource(source)) {
      if (source.egress?.adoption === "prepared") {
        await dependencies
          .preparedIssuer(source.egress.key.provider)
          .withdraw(source.egress, AbortSignal.timeout(PROTECTED_SOURCE_TIMEOUT_MS));
      }
      await dependencies.transactions.transact(async (state) => {
        await lockNamespace(state, namespace.id);
        const removed = await accessBindingsTargeting(
          state,
          namespace.id,
          "credential_source",
          source.id,
        );
        if (!(await state.credentialSources.deleteCredentialSource(namespace.id, source.id))) {
          throw new ResourceStateConflictError("The credential source changed during deletion.");
        }
        if (audit) {
          await state.audit.append(audit(removed));
        }
      });
      return;
    }
    if (source.type === "oauth2-refresh-token") {
      const result = await finishOAuthRevocation(namespaceId, source.id);
      if (result?.deleted) {
        await dependencies.transactions.transact((state) =>
          state.audit.append(audit!(result.removedAccessBindings)),
        );
      }
      return;
    }
    const removed = await retireManagedSource(namespace, source);
    await dependencies.transactions.transact((state) =>
      state.audit.append(audit!(removed.map(removedAccessBinding))),
    );
  }

  async function retireManagedSource(
    namespace: Readonly<Namespace>,
    source: Readonly<CredentialSource>,
  ) {
    const owner = ownedCredentialServiceDriver(source.credentialServiceInstanceId);
    await retireSourceDelivery(namespace, source);
    return driverOperation(
      () =>
        owner.removeSource(
          {
            sourceRef: credentialSourceRef(source),
            credentialServiceInstanceId: source.credentialServiceInstanceId,
          },
          AbortSignal.timeout(dependencies.credentialServiceTimeoutMs),
        ),
      "CredentialService",
    );
  }

  /** The same reference check and Driver teardown protect manual and automatic deletion.
   * A due check is claimed under the admission locks. A failed removal stays deleting
   * and is retried, including after a process restart. */
  async function cleanupDeploymentSources() {
    const instance = currentCredentialServiceInstanceId();
    const now = new Date().toISOString();
    const next = new Date(Date.now() + 60_000).toISOString();
    const due = await dependencies.transactions.transact(({ credentialSources }) =>
      credentialSources.listDueGitSources(instance, now, 8),
    );
    for (const { namespaceId, id } of due) {
      const retiring = await dependencies.transactions.transact(async (state) => {
        const namespace = await state.namespaces.lockNamespace(namespaceId);
        if (namespace?.status !== "ready") {
          return;
        }
        const store = state.credentialSources;
        const source = await store.lockCredentialSource(namespaceId, id);
        if (
          !isManagedCredentialServiceSource(source) ||
          source.type !== "github-app-installation" ||
          source.credentialServiceInstanceId !== instance ||
          !(await store.deferGitSourceCleanup(namespaceId, id, next, now)) ||
          (await store.findBlockingReference(namespaceId, id))
        ) {
          return;
        }
        if (
          source.state !== "deleting" &&
          !(await store.markCredentialSourceDeleting(namespaceId, id))
        ) {
          return;
        }
        return { namespace, source };
      });
      if (!retiring) {
        continue;
      }
      const audit = {
        id: `aud_${crypto.randomUUID()}`,
        installationId: dependencies.installationId,
        namespaceId,
        occurredAt: dependencies.clock().toISOString(),
        kind: "mutation",
        actorId: "unresolved",
        actor: { unresolved: true },
        source: "occ",
        action: "openclaw.credential_sources.cleanup",
        resource: credentialSourceRef(retiring.source),
      } as const;
      try {
        const removed = await retireManagedSource(retiring.namespace, retiring.source);
        await dependencies.transactions.transact(({ audit: log }) =>
          log.append({
            ...audit,
            outcome: "success",
            details: { removedAccessBindings: removed.map(removedAccessBinding) },
          }),
        );
      } catch {
        await dependencies.transactions.transact(({ audit: log }) =>
          log.append({
            ...audit,
            outcome: "failure",
            reasonCode: "CREDENTIAL_SOURCE_CLEANUP_RETRY",
          }),
        );
      }
    }
  }

  return {
    activateCredentialServiceInstance,
    bindGitHubApp,
    githubApp,
    githubOptions,
    verifyGitHubMembership,
    cleanupDeploymentSources,
    currentCredentialServiceInstanceId,
    ownedCredentialServiceDriver,
    createManagedCredentialSource,
    prepareDeploymentGitHubAppSource,
    validateDeploymentGitHubAppClient,
    updateManagedCredentialSource,
    deleteCredentialSource,
    finishOAuthRevocation,
  };
}

export type ManagedCredentialSources = ReturnType<typeof createManagedCredentialSources>;
