import { importConfigurationEffect } from "./import-configuration-effect.ts";
import {
  gatewayImportDestinationBinding,
  gatewayImportDestinationDigest,
  consumedGatewayDestinationMatches,
  requireGatewayImportSource,
} from "./gateway-import-destination.ts";
import { createGatewayImportProducer } from "./gateway-import-producer.ts";
import {
  requireCredentialDelivery,
  type CredentialDeliveryPolicy,
} from "./agent-credential-delivery.ts";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  gatewayImportRequest,
  gatewayImportRetryExpired,
  requireGatewayPreviewCompute,
  type FrozenGatewayImportPreview,
  type ProvisionGatewayImportInput,
} from "./gateway-import.ts";

import {
  CONTROLLER_WORK_AUDIT_ACTIONS,
  isGatewayConfigurationRecovery,
  isName,
  isServiceAccountHarnessAuth,
  repositoryAccessSelections,
  validPluginDriverIdentity,
  type Agent,
  type AgentNetworkProxy,
  type ComputeDriver,
  type DriverRegistrationRef,
  type SandboxDriver,
  type CredentialSource,
  type AuditEvent,
  type BackendRef,
  type HarnessAuthBinding,
  type HarnessExecutionMode,
  type IAMDriver,
  type OpenClawConfigurationDocument,
  type PluginApprovers,
  type PluginDesiredState,
  type SecretBindings,
} from "@openclaw-enterprise/contracts";
import {
  admitNetworkProxy,
  requestNetworkProxy,
  type createNetworkProxySourceAuthorization,
} from "./agent-network-proxy.ts";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";

import {
  requireDedicatedNativeSupport,
  requireSandboxExecutionMode,
  requireSandboxOpenClawMode,
  validateComputeAgentProvisioning,
  validateRepositoryTopology,
  validateWorkspaceSetupTopology,
} from "./agent-harness-topology.ts";
import {
  ISSUED_ACCOUNT_SOURCE_REQUIRED,
  SERVICE_ACCOUNT_CROSS_NAMESPACE,
  type createHarnessAuthOperations,
} from "./harness-auth.ts";
import {
  canonicalProvisioningJson,
  normalizeGatewayManagedMode,
  normalizeProvisioningConfiguration,
  normalizeProvisioningHarnessAuth,
  normalizeProvisioningWorkspace,
  parseProvisioningPlan,
  provisioningProgress,
  provisioningSources,
  requireProvisioningRequestId,
  supportsProvisioningIAM,
  validExecutionMode,
  type AgentProvisioningConfigurationInput,
  type AgentProvisioningDeploymentProgress,
  type ProvisionAgentInput,
  type ProvisionAgentResult,
} from "./agent-provisioning.ts";
import type { AgentProvisioningRecord } from "./ports/agent-provisioning.ts";
import type { createAgentDeploymentAdmission } from "./agent-deployment-admission.ts";
import {
  resolveConfiguredHarness,
  resolveConfiguredHarnessId,
  type ModelPolicyAgent,
} from "./configured-harness.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { workMatchesRevision, type ControllerWork } from "./controller-work.ts";
import { deploymentProgressForWork } from "./deployment-work-status.ts";
import {
  CallerStateDeniedError,
  ConfigurationHarnessError,
  DependencyUnavailableError,
  NamespaceNotReadyError,
  ResourceStateConflictError,
  ScopeViolationError,
  SecretBindingValidationError,
} from "./errors.ts";
import type { AgentRuntimeCredentials } from "./agent-runtime-credentials.ts";
import {
  rejectCrossNamespaceSecretSources,
  type ConfigurationOperations,
} from "./configuration-operations.ts";
import type { ControllerResourceValues } from "./controller-resource-values.ts";
import type { createDeploymentChannelChecks } from "./deployment-channels.ts";
import type { createSandboxPolicyOperations } from "./sandbox-policy.ts";
import { exactNamespace, lockNamespace, namespaceIdentity } from "./resource-scope.ts";
import { exactServiceAccount } from "./service-account-operations.ts";
import {
  normalizeAgentPlugins,
  normalizeAgentPluginApprovers,
  pluginOwner,
  validatePluginCredentialSources,
  type createAgentPluginValidation,
} from "./agent-plugin-validation.ts";
import type { NativeWorkerSupportSource } from "./native-worker-support.ts";
import {
  validateRepositoryBrokerNetworkProxy,
  validateRepositoryDeliveryProfiles,
  type createRepositoryPolicyOperations,
} from "./repository-policy.ts";
import { validRepositoryAccess } from "./repository-credential-validation.ts";
import { authorizeGatewayManagedModeChange, refuseTakenAgentName } from "./agent-drafts.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";

const GATEWAY_IMPORT_PREVIEW_UNAVAILABLE =
  "The confirmed Gateway import preview is unavailable. Obtain a new preview and submit it with a new request ID.";

export interface ProvisioningRequestDependencies {
  readonly credentialPolicy: CredentialDeliveryPolicy;
  readonly installationId: string;
  readonly resourceValues: Pick<ControllerResourceValues, "now" | "timestamp" | "nextIdentifier">;
  readonly requestAuditId: () => string | undefined;
  readonly backendId: (value: BackendRef | undefined) => BackendRef;
  readonly transactions: Pick<ControllerTransactions, "read" | "transact" | "hasContext">;
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "canRead" | "authorizeAgentPrincipal" | "holdAuthority"
  >;
  readonly runtimeCredentials: Pick<
    AgentRuntimeCredentials,
    "selectedComputeDriver" | "runtimeCredentialComputeDriver"
  >;
  readonly settings: Pick<
    ConfigurationOperations,
    "selectedDriver" | "validateConfigurationContent" | "authorizeBindings"
  >;
  readonly sandboxPolicy: Pick<ReturnType<typeof createSandboxPolicyOperations>, "sandboxDriver">;
  readonly sandboxRegistrationFor: (sandbox: SandboxDriver) => DriverRegistrationRef | undefined;
  readonly requireGatewaySourceDelivery: (instanceId: string, compute: ComputeDriver) => void;
  readonly authorizeNetworkProxySource: ReturnType<typeof createNetworkProxySourceAuthorization>;
  readonly selectedIAM: () => IAMDriver;
  readonly channels: Pick<
    ReturnType<typeof createDeploymentChannelChecks>,
    "validateChannelCredentials" | "assertEnabledChannelsInstalled"
  >;
  readonly modelPolicyAgent: (mode: HarnessExecutionMode) => ModelPolicyAgent;
  readonly validateProvisioningModel: ReturnType<
    typeof createAgentDeploymentAdmission
  >["validateProvisioningModel"];
  readonly harness: Pick<
    ReturnType<typeof createHarnessAuthOperations>,
    | "authorizeModelSource"
    | "requireCredentialSourceDrivers"
    | "credentialSourceHarnessAuthSnapshot"
  >;
  readonly plugins: Pick<
    ReturnType<typeof createAgentPluginValidation>,
    "validateAgentPlugins" | "validatePluginPlacement"
  >;
  readonly repository: Pick<
    ReturnType<typeof createRepositoryPolicyOperations>,
    "admitRepositoryCredentials" | "repositorySettings"
  >;
  readonly nativeWorkers: NativeWorkerSupportSource | undefined;
}

export function createProvisioningRequests(dependencies: ProvisioningRequestDependencies) {
  const {
    transactions,
    authority,
    runtimeCredentials,
    settings,
    sandboxPolicy,
    harness: harnessOperations,
    plugins: pluginValidation,
    repository,
    resourceValues,
  } = dependencies;

  type ProvisionAudit = (result: Readonly<ProvisionAgentResult>) => AuditEvent;
  type ConfigurationPreparation = {
    readonly key: string;
    readonly prepare: (
      agent: Pick<Agent, "id" | "namespaceId">,
      values: Readonly<OpenClawConfigurationDocument>,
    ) => Readonly<OpenClawConfigurationDocument>;
  };

  function requireReviewedDestination(
    preview: FrozenGatewayImportPreview,
    authorizedSource: Readonly<CredentialSource>,
  ) {
    const source = requireGatewayImportSource(authorizedSource);
    const sandbox = sandboxPolicy.sandboxDriver();
    const registration = sandbox && dependencies.sandboxRegistrationFor(sandbox);
    if (
      !sandbox ||
      !registration ||
      gatewayImportDestinationDigest(
        gatewayImportDestinationBinding(preview.namespaceId, source, sandbox),
        registration,
      ) !== preview.destinationBindingDigest
    ) {
      throw new ResourceStateConflictError(
        "The reviewed Gateway import destination changed. Obtain a new preview and submit it with a new request ID.",
      );
    }
  }

  async function replayProvisioning(
    state: PlatformUnitOfWork,
    principalId: string,
    replay: Readonly<AgentProvisioningRecord>,
    requestFingerprint: string,
    auditEvent?: ProvisionAudit,
  ) {
    // A committed import can owe only cleanup. Read its job, queue and DB-clock
    // expiry together, under the same initiator checks as the original status URL.
    const found = replay.plan.gatewayRestore
      ? await exactProvisioningWork(state, principalId, replay.namespaceId, replay.workId, "replay")
      : undefined;
    if (!found) {
      await authorizeProvisioningRecord(state, principalId, replay, { replayOnly: true });
    }
    if (replay.requestFingerprint !== requestFingerprint) {
      throw new ResourceStateConflictError(
        "The Agent provisioning request ID has a different plan.",
      );
    }
    const work = found ? found.work : await state.operations.findWork(replay.workId);
    const result = await provisioningResultForWork(
      state,
      principalId,
      found?.record ?? replay,
      work,
    );
    if (auditEvent) {
      await state.audit.append(auditEvent(result));
    }
    return result;
  }

  async function provisionAgent(
    principalId: string,
    input: ProvisionAgentInput | ProvisionGatewayImportInput,
    auditEvent?: ProvisionAudit,
    configurationPreparation?: ConfigurationPreparation,
  ): Promise<Readonly<ProvisionAgentResult>> {
    if (!("kind" in input)) {
      return provisionPlan(principalId, input, auditEvent, configurationPreparation);
    }
    await authorizeProvisioningRequest(principalId, input.namespaceId);
    if (configurationPreparation !== undefined) {
      throw new ResourceStateConflictError("Cannot override a confirmed Gateway import.");
    }
    const { namespaceId, body, fingerprint } = gatewayImportRequest(input);
    const { requestId, previewId, development } = body;
    const key = {
      installationId: dependencies.installationId,
      actorId: principalId,
      namespaceId,
      previewId,
    };
    // Initial Apply and a refused selection both resolve committed work first. A competing
    // admission holds this same Namespace lock through preview consumption and job creation.
    async function lookupAfterLock(state: PlatformUnitOfWork) {
      const ns = await lockNamespace(state, namespaceId);
      if (ns.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      const existing = await state.provisioning.findByRequest(namespaceId, principalId, requestId);
      if (existing !== undefined) {
        return {
          result: await replayProvisioning(state, principalId, existing, fingerprint, auditEvent),
        };
      }
      const preview = await state.provisioning.findGatewayImportPreview(key);
      if (!preview) {
        throw new ResourceStateConflictError(GATEWAY_IMPORT_PREVIEW_UNAVAILABLE);
      }
      const source = await harnessOperations.authorizeModelSource(
        state,
        principalId,
        namespaceId,
        preview.sourceId,
      );
      requireReviewedDestination(preview, source);
      if (preview.inventoryDigest !== body.inventoryDigest) {
        throw new ResourceStateConflictError(
          "No current confirmed Gateway import matches this request.",
        );
      }
      return { preview };
    }
    const lookup = await transactions.transact(
      lookupAfterLock,
      transactions.hasContext() ? undefined : { readCommitted: true },
    );
    if (lookup.result !== undefined) {
      return lookup.result;
    }
    const preview = lookup.preview;
    if (!isGatewayConfigurationRecovery(settings.selectedDriver().gatewayImportRecovery)) {
      throw new DependencyUnavailableError(
        "The selected Configuration Driver cannot recover Gateway import writes.",
      );
    }
    if (transactions.hasContext()) {
      throw new ResourceStateConflictError(
        "Gateway import selection requires an independent request.",
      );
    }
    const compute = runtimeCredentials.runtimeCredentialComputeDriver("provision");
    requireGatewayPreviewCompute(preview, compute);
    let workspaceManifestDigest: string;
    try {
      const result = await compute.selectInitialStateWorkspace(
        {
          ...key,
          restoreId: preview.restoreId,
          imageDigest: preview.imageDigest,
          archiveDigest: preview.archiveDigest,
          inventoryDigest: preview.inventoryDigest,
        },
        body.optionIds,
      );
      if (
        typeof result?.workspaceManifestDigest !== "string" ||
        !/^[a-f0-9]{64}$/u.test(result.workspaceManifestDigest)
      ) {
        throw new Error();
      }
      workspaceManifestDigest = result.workspaceManifestDigest;
    } catch {
      // Another Apply can commit and clean staging while selection is in flight.
      const latest = await transactions.transact(lookupAfterLock, { readCommitted: true });
      if (latest.result !== undefined) {
        return latest.result;
      }
      if (!isDeepStrictEqual(latest.preview, preview)) {
        throw new ResourceStateConflictError(GATEWAY_IMPORT_PREVIEW_UNAVAILABLE);
      }
      // Never disclose provider errors that might contain inventory or staging details.
      throw new ResourceStateConflictError(
        "Compute refused this Gateway import selection. Reopen the current preview and submit the choices it offers.",
      );
    }
    const configuration = normalizeProvisioningConfiguration(preview.configuration);
    if (
      resolveConfiguredHarnessId(
        configuration.values,
        dependencies.modelPolicyAgent("dedicated"),
      ) !== "openclaw" ||
      (configuration.values.channels !== undefined &&
        (asRecord(configuration.values.channels) === undefined ||
          Object.keys(configuration.values.channels as object).length !== 0))
    ) {
      throw new ResourceStateConflictError(
        "A confirmed Gateway import requires Dedicated OpenClaw with no channels.",
      );
    }
    return provisionPlan(
      principalId,
      {
        namespaceId,
        requestId,
        development,
        name: preview.name,
        configuration,
        harnessAuth: { method: "credential_source", sourceId: preview.sourceId },
        ...(preview.modelProviderId === undefined
          ? {}
          : { modelProviderId: preview.modelProviderId }),
        executionMode: "dedicated",
      },
      auditEvent,
      undefined,
      { preview, fingerprint, workspaceManifestDigest },
    );
  }

  async function provisionPlan(
    principalId: string,
    input: ProvisionAgentInput,
    auditEvent?: ProvisionAudit,
    configurationPreparation?: ConfigurationPreparation,
    gatewayImport?: {
      readonly preview: FrozenGatewayImportPreview;
      readonly fingerprint: string;
      readonly workspaceManifestDigest: string;
    },
  ): Promise<Readonly<ProvisionAgentResult>> {
    // Authorize the Namespace-level grants before reading the plan, as status and retry do: a
    // caller without them gets the same audited denial whatever the body says, and never a
    // validation answer about a Namespace they cannot provision in. A replay needs these too
    // (authorizeProvisioningRecord), so the order changes no authorized outcome.
    await authorizeProvisioningRequest(principalId, input.namespaceId);
    const requestId = requireProvisioningRequestId(input.requestId);
    if (!isName(input.name)) {
      throw new ScopeViolationError("The Agent name is invalid.");
    }
    const originalConfiguration = normalizeProvisioningConfiguration(input.configuration);
    const harnessAuth = normalizeProvisioningHarnessAuth(input.harnessAuth ?? null);
    const executionMode = input.executionMode ?? "embedded";
    if (!validExecutionMode(executionMode)) {
      throw new ScopeViolationError("The Agent Harness execution mode is invalid.");
    }
    const development = input.development === true;
    const gatewayManagedMode = normalizeGatewayManagedMode(input.gatewayManagedMode, true);
    const networkProxy =
      input.networkProxy === undefined ? undefined : requestNetworkProxy(input.networkProxy);
    await authorizeGatewayManagedModeChange(
      authority,
      dependencies.installationId,
      principalId,
      !gatewayManagedMode,
    );
    const backendId = dependencies.backendId(input.backendId);
    const plugins = normalizeAgentPlugins(input.plugins);
    const pluginApprovers = normalizeAgentPluginApprovers(input.pluginApprovers);
    const workspace = normalizeProvisioningWorkspace(
      input.initialWorkspaceFiles,
      input.workspaceDefaultsId,
    );
    const compute = runtimeCredentials.runtimeCredentialComputeDriver("provision");
    await admitNetworkProxy(compute, networkProxy, executionMode, originalConfiguration.values);
    const configurationDriver = settings.selectedDriver();
    if (
      compute.validateAgentProvisioning === undefined ||
      compute.getAgentRuntimeCredentialStatus === undefined ||
      (gatewayImport
        ? !isGatewayConfigurationRecovery(configurationDriver.gatewayImportRecovery)
        : configurationDriver.createExact === undefined ||
          configurationDriver.inspectExact === undefined)
    ) {
      throw new DependencyUnavailableError(
        "The selected Drivers do not support Agent provisioning recovery.",
      );
    }
    // executionMode is optional and defaults to embedded; name the supported mode as a request
    // the caller can fix, before the Compute Driver refuses the plan.
    const provisioningModes = compute.agentProvisioning?.executionModes;
    if (provisioningModes !== undefined && !provisioningModes.includes(executionMode)) {
      throw new ConfigurationHarnessError(
        `Agent provisioning needs ${provisioningModes.join(" or ")} execution; this request uses ${executionMode} execution. Set executionMode.`,
      );
    }
    // A rule about the request body, checked after the Namespace grants: name it (400) instead
    // of hiding it as a scope miss.
    if (harnessAuth === null || harnessAuth.method === "runtime") {
      throw new SecretBindingValidationError(
        "Agent provisioning requires dedicated Harness authentication.",
      );
    }
    if (harnessAuth.method === "codex_pat") {
      if (harnessAuth.source.namespaceId !== input.namespaceId) {
        throw new SecretBindingValidationError(SERVICE_ACCOUNT_CROSS_NAMESPACE);
      }
      throw new ResourceStateConflictError(ISSUED_ACCOUNT_SOURCE_REQUIRED);
    }
    const acceptedInput = Object.freeze({
      requestId,
      namespaceId: input.namespaceId,
      name: input.name,
      configuration: originalConfiguration,
      ...(input.modelProviderId === undefined ? {} : { modelProviderId: input.modelProviderId }),
      ...(configurationPreparation === undefined
        ? {}
        : { configurationPreparation: configurationPreparation.key }),
      ...(workspace.initialWorkspaceFiles === undefined
        ? {}
        : { initialWorkspaceFiles: workspace.initialWorkspaceFiles }),
      ...(workspace.workspaceDefaultsId === undefined
        ? {}
        : { workspaceDefaultsId: workspace.workspaceDefaultsId }),
      ...(backendId === undefined ? {} : { backendId }),
      harnessAuth,
      executionMode,
      ...(development ? { development } : {}),
      gatewayManagedMode,
      ...(networkProxy === undefined ? {} : { networkProxy }),
      ...(plugins === undefined ? {} : { plugins }),
      ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
      ...(input.repositoryAccess === undefined ? {} : { repositoryAccess: input.repositoryAccess }),
    });
    const requestFingerprintHex =
      gatewayImport?.fingerprint ??
      createHash("sha256").update(canonicalProvisioningJson(acceptedInput)).digest("hex");
    // The Configuration rules Configuration save applies, for the plan's values and bindings. The
    // Configuration serves only this Agent, so its model policy refusals offer the runtimes this
    // Agent can run, as its admission's do (finding 3036).
    async function validateContent(configurationInput: AgentProvisioningConfigurationInput) {
      await configurationDriver.validateSize?.(configurationInput.values);
      settings.validateConfigurationContent(
        configurationInput.values,
        undefined,
        configurationInput.secretBindings ?? {},
        dependencies.modelPolicyAgent(executionMode),
      );
      await configurationDriver.validate({
        id: "cfg_00000000-0000-4000-8000-000000000000",
        namespaceId: input.namespaceId,
        kind: "agent",
        generation: 1,
        values: configurationInput.values,
        ...(configurationInput.secretBindings === undefined
          ? {}
          : { secretBindings: configurationInput.secretBindings }),
        createdAt: resourceValues.timestamp(),
      });
    }

    async function prepareNewRequest(
      originalConfiguration: AgentProvisioningConfigurationInput,
      harnessAuth: Extract<HarnessAuthBinding, { method: "credential_source" }>,
    ) {
      let configurationInput = originalConfiguration;
      let reservedAgentId: string | undefined;
      if (configurationPreparation !== undefined) {
        reservedAgentId = resourceValues.nextIdentifier("agent");
        configurationInput = normalizeProvisioningConfiguration({
          ...configurationInput,
          values: configurationPreparation.prepare(
            { id: reservedAgentId, namespaceId: input.namespaceId },
            configurationInput.values,
          ),
        });
      }
      // Reject foreign references before channel validation can report them as a scope miss.
      rejectCrossNamespaceSecretSources(input.namespaceId, configurationInput.secretBindings);
      // Before the Channel Driver, which reads only an env SecretRef: it would answer a channel
      // credential reference form these rules name (an unbound name, `$NAME`, a fallback, other
      // text) with its generic binding refusal (finding 2506). Admission repeats them below.
      await validateContent(configurationInput);
      dependencies.channels.assertEnabledChannelsInstalled(configurationInput.values);
      const configured = resolveConfiguredHarness(
        configurationInput.values,
        dependencies.modelPolicyAgent(executionMode),
      );
      const harness = {
        id: configured.harnessId,
        version: "provisioning",
        mode: executionMode,
      };
      requireCredentialDelivery(
        dependencies.credentialPolicy,
        sandboxPolicy.sandboxDriver(),
        {
          executionMode,
          harnessAuth,
          repositoryAccess: input.repositoryAccess,
        },
        development,
      );
      // Refuse a known unsupported Harness topology before Channel preflight can resolve
      // credentials or contact a provider. Stored work repeats this check on every admission.
      requireDedicatedNativeSupport(
        harness,
        sandboxPolicy.sandboxDriver(),
        dependencies.nativeWorkers,
        { configuration: configurationInput.values },
      );
      await transactions.transact(async (state) => {
        const namespace = await lockNamespace(state, input.namespaceId);
        if (namespace.status !== "ready") {
          throw new NamespaceNotReadyError();
        }
        const source = await harnessOperations.authorizeModelSource(
          state,
          principalId,
          input.namespaceId,
          harnessAuth.sourceId,
        );
        await dependencies.validateProvisioningModel(
          state,
          acceptedInput,
          source,
          harnessOperations.credentialSourceHarnessAuthSnapshot(source, harness),
          compute,
          harness,
          configured,
          configurationInput.secretBindings,
        );
      });
      validateComputeAgentProvisioning(compute, executionMode, configurationInput.values);
      await dependencies.channels.validateChannelCredentials(
        principalId,
        input.namespaceId,
        configurationInput,
        () => authorizeProvisioningRequest(principalId, input.namespaceId),
      );
      return { configurationInput, reservedAgentId };
    }

    const replay = await transactions.read((state) =>
      state.provisioning.findByRequest(input.namespaceId, principalId, requestId),
    );
    // Reserve identity before preparing values, but expose agentId only after the Agent exists.
    // The request fingerprint covers the original input and preparation choice, so retries
    // reuse the saved plan even if Installation routing changes.
    const prepared =
      replay === undefined
        ? await prepareNewRequest(originalConfiguration, harnessAuth)
        : { configurationInput: originalConfiguration, reservedAgentId: undefined };
    const { configurationInput, reservedAgentId } = prepared;
    const admit = async (state: PlatformUnitOfWork) => {
      const namespace = await lockNamespace(state, input.namespaceId);
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      const replay = await state.provisioning.findByRequest(namespace.id, principalId, requestId);
      if (replay !== undefined) {
        return replayProvisioning(state, principalId, replay, requestFingerprintHex, auditEvent);
      }

      const workId = `agent-provisioning:${createHash("sha256")
        .update(`${namespace.id}\0${principalId}\0${requestId}`)
        .digest("hex")
        .slice(0, 32)}`;

      await authority.authorize(principalId, "create", {
        kind: "agent",
        id: namespace.id,
        namespaceId: namespace.id,
      });
      await authority.authorize(principalId, "create", {
        kind: "configuration",
        id: namespace.id,
        namespaceId: namespace.id,
      });
      const { driver, releases } = await pluginValidation.validateAgentPlugins(
        state,
        namespace.id,
        principalId,
        plugins,
        pluginApprovers,
        () => configurationInput.values,
      );
      // Provisioning creates the Agent before it has tool sources. Bind the account
      // on the saved Agent after the initial install.
      await validatePluginCredentialSources(driver, plugins, [], undefined, undefined, releases);
      const modelSource = await authorizeProvisioningSources(
        state,
        principalId,
        namespace.id,
        configurationInput.secretBindings,
        harnessAuth,
        networkProxy,
        compute,
      );
      await validateContent(configurationInput);
      const repositoryAccess = repository.repositorySettings(namespace.id, input.repositoryAccess);
      validateRepositoryDeliveryProfiles(repositoryAccessSelections(repositoryAccess));
      // Refuse repository bindings the topology cannot deliver, with Agent create's 409, before
      // queueing work the worker's admission would refuse (finding 1145). Unlike Agent save, a
      // Compute Driver without repository support is refused here too: deployment would be.
      // authorizeProvisioningRecord repeats this check for the stored record, after the Harness
      // authentication check; this copy also runs where no durable record can be stored.
      if (repositoryAccess?.repositories.length) {
        validateRepositoryTopology(
          compute,
          {
            id: resolveConfiguredHarnessId(
              configurationInput.values,
              dependencies.modelPolicyAgent(executionMode),
            ),
            version: "provisioning",
            mode: executionMode,
          },
          sandboxPolicy.sandboxDriver()?.id,
        );
      }
      // Plugins the Plugin Driver cannot run in this Harness, as Agent save refuses them;
      // authorizeProvisioningRecord repeats this check for the stored record.
      if (driver) {
        pluginValidation.validatePluginPlacement(driver, plugins, {
          id: resolveConfiguredHarnessId(
            configurationInput.values,
            dependencies.modelPolicyAgent(executionMode),
          ),
          mode: executionMode,
        });
      }
      // A Codex network proxy that blocks the repository credential broker, as Agent save refuses
      // it; authorizeProvisioningRecord repeats this check for the stored record.
      if (repositoryAccess?.repositories.length) {
        validateRepositoryBrokerNetworkProxy(
          {
            id: resolveConfiguredHarnessId(
              configurationInput.values,
              dependencies.modelPolicyAgent(executionMode),
            ),
            mode: executionMode,
          },
          configurationInput.values,
          sandboxPolicy.sandboxDriver(),
        );
      }
      // The worker's Agent create refuses a taken name; refuse it here instead of accepting work
      // that can only fail (finding 2420). Under the Namespace lock that Agent create also takes.
      // Like the preflight and Agent create, the 409 comes after the plan's other checks, so a
      // rename never uncovers a different refusal. A request admitted alongside with the same
      // name still fails in its job.
      await refuseTakenAgentName(state, namespace.id, input.name);
      if (gatewayImport !== undefined) {
        // Preflight may have waited on a Driver. Recheck expiry and ownership on the database
        // clock; only this transaction may spend the same frozen preview that Compute selected.
        requireGatewayPreviewCompute(
          gatewayImport.preview,
          runtimeCredentials.runtimeCredentialComputeDriver("provision"),
        );
        requireReviewedDestination(gatewayImport.preview, modelSource);
        const consumed = await state.provisioning.consumeGatewayImportPreview(
          gatewayImport.preview,
        );
        if (!isDeepStrictEqual(consumed, gatewayImport.preview)) {
          throw new ResourceStateConflictError(GATEWAY_IMPORT_PREVIEW_UNAVAILABLE);
        }
      }
      const record = await state.provisioning.create(
        {
          workId,
          namespaceId: namespace.id,
          actorId: principalId,
          requestId,
          requestFingerprint: requestFingerprintHex,
          plan: {
            name: input.name,
            ...(gatewayImport === undefined
              ? {}
              : {
                  gatewayRestore: {
                    previewId: gatewayImport.preview.previewId,
                    restoreId: gatewayImport.preview.restoreId,
                    imageDigest: gatewayImport.preview.imageDigest,
                    archiveDigest: gatewayImport.preview.archiveDigest,
                    inventoryDigest: gatewayImport.preview.inventoryDigest,
                    computeImplementation: gatewayImport.preview.compute.implementation,
                    workspaceManifestDigest: gatewayImport.workspaceManifestDigest,
                    deadlineAt: gatewayImport.preview.stagingRetainedUntil,
                  },
                }),
            ...(reservedAgentId === undefined ? {} : { reservedAgentId }),
            configuration: configurationInput,
            ...(input.modelProviderId === undefined
              ? {}
              : { modelProviderId: input.modelProviderId }),
            harnessAuth,
            executionMode,
            development,
            gatewayManagedMode,
            ...(networkProxy === undefined ? {} : { networkProxy }),
            ...(backendId === undefined ? {} : { backendId }),
            ...(plugins === undefined ? {} : { plugins }),
            ...(driver && plugins && Object.keys(plugins).length
              ? { pluginDriver: pluginOwner(driver) }
              : {}),
            ...(pluginApprovers === undefined ? {} : { pluginApprovers }),
            ...(repositoryAccess === undefined ? {} : { repositoryAccess }),
            ...(workspace.initialWorkspaceFiles === undefined
              ? {}
              : { initialWorkspaceFiles: workspace.initialWorkspaceFiles }),
            ...(workspace.workspaceDefaultsId === undefined
              ? {}
              : { workspaceDefaultsId: workspace.workspaceDefaultsId }),
            drivers: {
              compute: compute.id,
              configuration: configurationDriver.id,
              ...(gatewayImport
                ? { configurationImplementation: configurationDriver.implementation }
                : {}),
              iam: dependencies.selectedIAM().id,
            },
          },
        },
        dependencies.requestAuditId(),
      );
      await authorizeProvisioningRecord(state, principalId, record.record, {
        admission: true,
      });
      await state.audit.append({
        id: `aud_${crypto.randomUUID()}`,
        installationId: dependencies.installationId,
        namespaceId: namespace.id,
        occurredAt: resourceValues.timestamp(),
        kind: "mutation",
        actorId: principalId,
        source: "occ",
        action: "openclaw.agents.provision",
        resource: { kind: "agent", namespaceId: namespace.id, id: namespace.id },
        outcome: "success",
        details: { workId },
      });
      const result = Object.freeze({ provisioning: provisioningProgress(record.record) });
      if (auditEvent) {
        await state.audit.append(auditEvent(result));
      }
      return result;
    };
    return transactions.transact(
      admit,
      gatewayImport !== undefined && !transactions.hasContext()
        ? { readCommitted: true }
        : undefined,
    );
  }

  async function getAgentProvisioning(
    principalId: string,
    namespaceId: string,
    workId: string,
  ): Promise<Readonly<ProvisionAgentResult>> {
    await authorizeProvisioningRequest(principalId, namespaceId);
    return transactions.transact(async (state) => {
      const { record, work } = await exactProvisioningWork(state, principalId, namespaceId, workId);
      if (work === undefined) {
        throw new DependencyUnavailableError("The provisioning work is unavailable.");
      }
      return provisioningResultForWork(state, principalId, record, work);
    });
  }

  async function retryAgentProvisioning(
    principalId: string,
    namespaceId: string,
    workId: string,
  ): Promise<Readonly<ProvisionAgentResult>> {
    await authorizeProvisioningRequest(principalId, namespaceId);
    return transactions.transact(async (state) => {
      await authority.holdAuthority(state);
      const namespace = await lockNamespace(state, namespaceId);
      const {
        record,
        work: observed,
        gatewayRestoreExpired,
        cleanupEffect,
      } = await exactProvisioningWork(state, principalId, namespace.id, workId, "retry");
      const agent =
        record.agentId === undefined
          ? undefined
          : await state.agents.lockAgent(namespace.id, record.agentId);
      if (namespace.status !== "ready") {
        throw new ResourceStateConflictError(
          "The Agent lifecycle does not allow provisioning retry.",
        );
      }
      if (
        agent !== undefined &&
        (agent.status !== "active" || agent.desiredRuntimeState !== "stopped")
      ) {
        throw new ResourceStateConflictError(
          "The Agent lifecycle does not allow provisioning retry.",
        );
      }
      if (
        record.status === "cancelled" ||
        record.revisionId !== undefined ||
        (record.agentId !== undefined &&
          (await state.revisions.listRevisionMetadata(namespaceId, record.agentId)).length !== 0)
      ) {
        throw new ResourceStateConflictError(
          "Provisioning cannot retry after cancellation or deployment handoff.",
        );
      }
      const cleanupOnly = cleanupEffect !== undefined;
      if (gatewayRestoreExpired && !cleanupOnly) {
        throw gatewayImportRetryExpired(record.agentId);
      }
      // Full admission, including the native support, plugin policy, Compute plan and Harness
      // authentication checks the status read skips.
      if (!cleanupOnly) {
        if (record.progress.importCleanupOnly) {
          throw new ResourceStateConflictError(
            "Configuration cleanup cannot restart this Gateway import. Obtain a new preview and request ID.",
          );
        }
        await authorizeProvisioningRecord(state, principalId, record);
      }
      const active = record.status === "queued" || record.status === "running";
      // A confirmed empty reservation needs explicit permission even when this job
      // is already scheduled. The repository serializes that grant with claiming.
      if (active && !cleanupEffect?.reservationReceipt) {
        return Object.freeze({
          provisioning: provisioningProgress(record, observed, resourceValues.now()),
        });
      }
      const retried = await state.provisioning.retryByWorkId(
        namespaceId,
        workId,
        principalId,
        cleanupOnly,
      );
      const requestId = dependencies.requestAuditId();
      if (requestId !== undefined && !active) {
        await state.audit.append({
          id: `aud_${crypto.randomUUID()}`,
          installationId: dependencies.installationId,
          namespaceId,
          occurredAt: resourceValues.timestamp(),
          kind: "mutation",
          actorId: principalId,
          source: "occ",
          action: CONTROLLER_WORK_AUDIT_ACTIONS.queued,
          resource:
            retried.agentId === undefined
              ? { kind: "namespace", id: namespaceId, namespaceId }
              : { kind: "agent", id: retried.agentId, namespaceId },
          outcome: "success",
          requestId,
          details: {
            workId: retried.workId,
            ...(retried.agentId === undefined ? {} : { agentId: retried.agentId }),
            reasonCode: "PROVISIONING_RETRY_REQUESTED",
          },
        });
      }
      const work = await state.operations.findWork(record.workId);
      return Object.freeze({
        provisioning: provisioningProgress(retried, work, resourceValues.now()),
      });
    });
  }

  async function provisioningResultForWork(
    state: PlatformReadView,
    principalId: string,
    record: Readonly<AgentProvisioningRecord>,
    work: ControllerWork | undefined,
  ): Promise<Readonly<ProvisionAgentResult>> {
    const now = resourceValues.now();
    const deploymentProgress = await provisioningDeploymentProgress(
      state,
      principalId,
      record,
      work,
    );
    return Object.freeze({
      provisioning: provisioningProgress(record, work, now, deploymentProgress),
    });
  }

  /**
   * The initial deployment's progress for a job waiting on it after handoff (finding 1634).
   * The provisioning read does not check `agent_revision:read`, which the deployment read
   * needs, so a caller without it gets undefined and the job reports only its own deferral.
   */
  async function provisioningDeploymentProgress(
    state: PlatformReadView,
    principalId: string,
    record: Readonly<AgentProvisioningRecord>,
    work: { readonly state: string } | undefined,
  ): Promise<AgentProvisioningDeploymentProgress | undefined> {
    const revisionId = record.revisionId;
    if (
      revisionId === undefined ||
      record.agentId === undefined ||
      (record.status !== "queued" && record.status !== "running") ||
      work === undefined ||
      work.state === "failed_permanent"
    ) {
      return undefined;
    }
    const key = `agent_revision:${revisionId}:reconcile`;
    const deployment = await state.operations.findWork(key);
    if (
      deployment === undefined ||
      !workMatchesRevision(deployment, {
        namespaceId: record.namespaceId,
        agentId: record.agentId,
        id: revisionId,
      }) ||
      !(await authority.canRead(principalId, {
        kind: "agent_revision",
        id: revisionId,
        namespaceId: record.namespaceId,
        parentAgentId: record.agentId,
      }))
    ) {
      return undefined;
    }
    return deploymentProgressForWork(
      deployment,
      deployment.state === "queued" || deployment.state === "claimed"
        ? await state.operations.findWorkAttempt(key)
        : undefined,
    );
  }

  /**
   * The provisioning grants that need only the requested Namespace. Status and retry check them
   * before any lookup, so a caller without them gets the same audited denial whether or not the
   * Namespace or work item exists. The gatewayManagedMode check needs the request or saved plan.
   */
  async function authorizeProvisioningRequest(
    principalId: string,
    namespaceId: string,
  ): Promise<void> {
    namespaceIdentity(namespaceId);
    await authority.authorize(principalId, "create", {
      kind: "agent",
      namespaceId,
      id: namespaceId,
    });
    await authority.authorize(principalId, "create", {
      kind: "configuration",
      namespaceId,
      id: namespaceId,
    });
  }

  async function authorizeProvisioningRecord(
    state: PlatformUnitOfWork,
    principalId: string,
    record: Readonly<AgentProvisioningRecord>,
    {
      statusRead,
      admission = false,
      cleanupOnly = false,
      terminalExpiryRead = false,
      replayOnly = false,
    }: {
      readonly cleanupOnly?: boolean;
      readonly terminalExpiryRead?: boolean;
      readonly replayOnly?: boolean;
      readonly statusRead?: "status" | "retry";
      readonly admission?: boolean;
    } = {},
  ): Promise<void> {
    const savedImportRead =
      terminalExpiryRead || (replayOnly && record.plan.gatewayRestore !== undefined);
    const namespaceId = record.namespaceId;
    await authorizeProvisioningRequest(principalId, namespaceId);
    if (record.agentId !== undefined) {
      for (const action of ["read", "operate", "deploy"] as const) {
        await authority.authorize(principalId, action, {
          kind: "agent",
          namespaceId,
          id: record.agentId,
        });
      }
    }
    if (record.configurationId !== undefined) {
      for (const action of ["read", "update"] as const) {
        await authority.authorize(principalId, action, {
          kind: "configuration",
          namespaceId,
          id: record.configurationId,
        });
      }
    }
    const plan = parseProvisioningPlan(record);
    await authorizeGatewayManagedModeChange(
      authority,
      dependencies.installationId,
      principalId,
      !plan.gatewayManagedMode,
    );
    if (!savedImportRead && !supportsProvisioningIAM(dependencies.selectedIAM())) {
      throw new DependencyUnavailableError(
        "Agent provisioning requires transactional Namespace policy management.",
      );
    }
    const acceptedDrivers = asRecord(record.plan.drivers);
    const importReadWithoutOutputs =
      (statusRead !== undefined || replayOnly) &&
      record.plan.gatewayRestore !== undefined &&
      record.completedPhase === "admitted" &&
      record.progress.pendingEffect === undefined &&
      record.progress.effectReceipt === undefined &&
      record.progress.unrecordedConfigurationId === undefined &&
      record.agentId === undefined &&
      record.configurationId === undefined &&
      record.revisionId === undefined;
    // A cleaned import keeps its no-forward marker after the Driver receipt is consumed.
    const settledCleanupRead =
      importReadWithoutOutputs && record.progress.importCleanupOnly === true;
    if (cleanupOnly || settledCleanupRead) {
      const selected = settings.selectedDriver();
      if (
        (!settledCleanupRead && !importConfigurationEffect(record)) ||
        acceptedDrivers?.iam !== dependencies.selectedIAM().id ||
        acceptedDrivers.configuration !== selected.id ||
        acceptedDrivers.configurationImplementation !== selected.implementation ||
        (!savedImportRead && !selected.gatewayImportRecovery)
      ) {
        throw new DependencyUnavailableError(
          "The accepted import Configuration Driver is unavailable.",
        );
      }
      // Compensation reads neither staging nor Sources; it cannot admit any forward operation.
      return;
    }
    const compute = savedImportRead
      ? runtimeCredentials.selectedComputeDriver()
      : runtimeCredentials.runtimeCredentialComputeDriver("provision");
    if (!savedImportRead) {
      await admitNetworkProxy(
        compute,
        plan.networkProxy,
        plan.executionMode,
        plan.configuration.values,
      );
    }
    const configurationDriver = settings.selectedDriver();
    const restore = asRecord(record.plan.gatewayRestore);
    if (
      (restore !== undefined &&
        (restore.computeImplementation !== compute.implementation ||
          (acceptedDrivers?.configurationImplementation !== undefined &&
            acceptedDrivers.configurationImplementation !== configurationDriver.implementation) ||
          (!statusRead &&
            !replayOnly &&
            record.completedPhase === "admitted" &&
            (!configurationDriver.gatewayImportRecovery ||
              acceptedDrivers?.configurationImplementation === undefined)))) ||
      acceptedDrivers?.compute !== compute.id ||
      acceptedDrivers.configuration !== configurationDriver.id ||
      acceptedDrivers.iam !== dependencies.selectedIAM().id ||
      (!savedImportRead &&
        (compute.validateAgentProvisioning === undefined ||
          compute.getAgentRuntimeCredentialStatus === undefined)) ||
      (!restore &&
        (configurationDriver.createExact === undefined ||
          configurationDriver.inspectExact === undefined))
    ) {
      throw new DependencyUnavailableError("The accepted provisioning Drivers are unavailable.");
    }
    if (
      terminalExpiryRead &&
      importReadWithoutOutputs &&
      record.progress.importCleanupOnly === undefined &&
      record.progress.importSender === undefined &&
      plan.harnessAuth?.method === "credential_source"
    ) {
      // No write was sent. The original actor needs the saved result, not a usable
      // Source or a new login. Check the exact grants without resolving the Sources.
      rejectCrossNamespaceSecretSources(namespaceId, plan.configuration.secretBindings);
      for (const source of provisioningSources(namespaceId, plan)) {
        await authority.authorize(principalId, "operate", source);
      }
      return;
    }
    // Compute plan validation is admission for writes and ordinary provisioning replay, like the
    // plugin policy below: a status read still reports the stored work after an Installation
    // gateway or routing change makes the Compute Driver refuse the plan.
    if (!statusRead && !savedImportRead) {
      validateComputeAgentProvisioning(compute, plan.executionMode, plan.configuration.values);
      // Opting in cannot make an unsupported Repository profile usable.
      const repositoryAccess = validRepositoryAccess(record.plan.repositoryAccess)
        ? record.plan.repositoryAccess
        : undefined;
      if (repositoryAccess) {
        validateRepositoryDeliveryProfiles(repositoryAccessSelections(repositoryAccess));
      }
      requireCredentialDelivery(
        dependencies.credentialPolicy,
        sandboxPolicy.sandboxDriver(),
        {
          executionMode: plan.executionMode,
          harnessAuth: plan.harnessAuth,
          repositoryAccess,
        },
        plan.development,
      );
    }
    if (record.status === "failed") {
      // A failed plan does not keep its credential sources from deletion; say which is gone.
      await assertProvisioningSourcesExist(state, namespaceId, plan);
    }
    const source = await authorizeProvisioningSources(
      state,
      principalId,
      namespaceId,
      plan.configuration.secretBindings,
      plan.harnessAuth,
      plan.networkProxy,
      statusRead || savedImportRead ? undefined : compute,
    );
    dependencies.backendId(record.plan.backendId as BackendRef | undefined);
    const agent =
      record.agentId === undefined
        ? undefined
        : await state.agents.findAgent(namespaceId, record.agentId);
    if (record.agentId !== undefined && agent === undefined) {
      throw new ScopeViolationError("The provisioning Agent is unavailable.");
    }
    const configured = savedImportRead
      ? undefined
      : resolveConfiguredHarness(
          plan.configuration.values,
          dependencies.modelPolicyAgent(plan.executionMode),
        );
    if (agent !== undefined) {
      await authority.authorizeAgentPrincipal(principalId, agent, "operate", {
        kind: "credential_source",
        namespaceId,
        id: source.id,
      });
    }
    if (configured === undefined) {
      // A saved import read needs the selected Sandbox, not a new Harness or login.
      if (sandboxPolicy.sandboxDriver() === undefined) {
        throw new DependencyUnavailableError("The selected Sandbox Driver is unavailable.");
      }
      return;
    }
    const harness = {
      id: configured.harnessId,
      version: "provisioning",
      mode: plan.executionMode,
    };
    // Status reads need the current grant but do not prepare a new login.
    const auth =
      statusRead === "status"
        ? undefined
        : harnessOperations.credentialSourceHarnessAuthSnapshot(source, harness);
    const sandbox = sandboxPolicy.sandboxDriver();
    // Runtime image native worker support is admission for writes and ordinary provisioning replay, like
    // the plugin policy below: a status read still reports the stored work after the image loses it.
    requireDedicatedNativeSupport(harness, sandbox, dependencies.nativeWorkers, {
      runtimeImage: !statusRead,
      stored: !admission,
      configuration: plan.configuration.values,
    });
    if (auth !== undefined) {
      harnessOperations.requireCredentialSourceDrivers(auth, sandbox);
    }
    // Static support and real Configuration transformation are write admission; status reads
    // must still report stored work after Installation settings change.
    if (!statusRead) {
      requireSandboxExecutionMode(sandbox, harness.mode);
      if (harness.id === "openclaw") {
        requireSandboxOpenClawMode(sandbox, harness.mode);
      }
    }
    const effectiveConfiguration = statusRead
      ? plan.configuration.values
      : (sandbox?.configureAgent?.(plan.configuration.values, harness) ??
        plan.configuration.values);
    if (resolveConfiguredHarnessId(effectiveConfiguration) !== harness.id) {
      throw new ScopeViolationError("A Sandbox Driver cannot change the selected Harness runtime.");
    }
    if (compute.validateHarnessAuth === undefined) {
      throw new DependencyUnavailableError(
        "The Compute Driver cannot validate Harness authentication.",
      );
    }
    if (auth === undefined) {
      return;
    }
    if (!statusRead) {
      const plugins = normalizeAgentPlugins(record.plan.plugins as PluginDesiredState | undefined);
      // A Template can change while the request is queued. Check its current routes
      // before the Worker creates a Configuration, Agent or transport credentials.
      await dependencies.validateProvisioningModel(
        state,
        { namespaceId, ...plan, ...(plugins === undefined ? {} : { plugins }) },
        source,
        auth,
        compute,
        harness,
        configured,
        plan.configuration.secretBindings,
      );
      if (asRecord(record.plan)?.initialWorkspaceFiles !== undefined) {
        validateWorkspaceSetupTopology(compute, harness, effectiveConfiguration, sandbox?.id);
      }
      // The request checks repository bindings before queueing (provisionAgent); retry and the
      // worker check them again until the Agent exists, when admitRepositoryCredentials does.
      const repositories = asRecord(record.plan.repositoryAccess)?.repositories;
      if (agent === undefined && Array.isArray(repositories) && repositories.length > 0) {
        validateRepositoryTopology(compute, harness, sandbox?.id);
      }
      const { driver } = await pluginValidation.validateAgentPlugins(
        state,
        namespaceId,
        principalId,
        plugins,
        normalizeAgentPluginApprovers(record.plan.pluginApprovers as PluginApprovers | undefined),
        () => effectiveConfiguration,
        {
          ...(plugins && { plugins }),
          ...(validPluginDriverIdentity(record.plan.pluginDriver)
            ? { pluginDriver: record.plan.pluginDriver }
            : {}),
        },
        "stored",
      );
      if (driver) {
        pluginValidation.validatePluginPlacement(driver, plugins, harness);
      }
      if (Array.isArray(repositories) && repositories.length > 0) {
        validateRepositoryBrokerNetworkProxy(harness, effectiveConfiguration, sandbox);
      }
    }
    // Retry keeps this admission before its lifecycle checks.
    if (agent !== undefined) {
      repository.admitRepositoryCredentials(
        agent,
        compute,
        harness,
        sandboxPolicy.sandboxDriver()?.id,
        resourceValues.now().getTime(),
      );
    }
    if (restore && !admission && !statusRead && !replayOnly) {
      const selected = sandboxPolicy.sandboxDriver();
      if (
        !(await consumedGatewayDestinationMatches(
          state,
          namespaceId,
          record.workId,
          source,
          selected,
          selected && dependencies.sandboxRegistrationFor(selected),
        ))
      ) {
        throw new ResourceStateConflictError(
          "The reviewed Gateway import destination changed. Obtain a new preview and submit it with a new request ID.",
        );
      }
    }
  }

  async function exactProvisioningWork(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    workId: string,
    operation: "status" | "retry" | "replay" = "status",
  ) {
    if (!isNonEmptyString(workId)) {
      throw new ScopeViolationError("The exact provisioning work identity is missing.");
    }
    await exactNamespace(state, namespaceId);
    // The job and its queue row come from one statement: status derives from both.
    const found = await state.provisioning.findWithWork(workId);
    if (found === undefined || found.record.namespaceId !== namespaceId) {
      throw new ScopeViolationError(
        "The provisioning work does not belong to the exact Namespace.",
      );
    }
    if (found.record.actorId !== principalId) {
      throw new CallerStateDeniedError(
        operation === "retry"
          ? "Only the initiating actor can retry provisioning."
          : "Only the initiating actor can read provisioning status.",
      );
    }
    const cleanupEffect =
      found.gatewayRestoreExpired || found.record.progress.importCleanupOnly === true
        ? importConfigurationEffect(found.record)
        : undefined;
    // Without a recoverable Configuration effect, retry can only refuse a terminal expiry.
    // Authorize that result like GET. A later deadline does not change an unrelated failure.
    const terminalExpiryRead =
      cleanupEffect === undefined &&
      found.gatewayRestoreExpired === true &&
      found.record.status === "failed" &&
      found.work?.state === "failed_permanent" &&
      found.work.reasonCode === "PROVISIONING_REJECTED" &&
      found.record.progress.importDeadlineReached === true;
    const readOperation = terminalExpiryRead ? "status" : operation;
    await authorizeProvisioningRecord(state, principalId, found.record, {
      ...(readOperation === "replay" ? { replayOnly: true } : { statusRead: readOperation }),
      terminalExpiryRead,
      cleanupOnly: cleanupEffect !== undefined,
    });
    return { ...found, cleanupEffect };
  }

  async function assertProvisioningSourcesExist(
    state: PlatformUnitOfWork,
    namespaceId: string,
    plan: ReturnType<typeof parseProvisioningPlan>,
  ): Promise<void> {
    for (const { id } of provisioningSources(namespaceId, plan)) {
      if ((await state.credentialSources.findCredentialSource(namespaceId, id)) === undefined) {
        throw new ResourceStateConflictError(
          `Credential source ${id}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`,
        );
      }
    }
    const auth = plan.harnessAuth;
    if (
      isServiceAccountHarnessAuth(auth) &&
      (await state.serviceAccounts.findServiceAccount(namespaceId, auth.source.id)) === undefined
    ) {
      throw new ResourceStateConflictError(
        `ServiceAccount ${auth.source.id}, which this provisioning request uses, was deleted. Submit a new Agent provisioning request.`,
      );
    }
  }

  async function authorizeProvisioningSources(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    bindings: SecretBindings | undefined,
    harnessAuth: HarnessAuthBinding | null,
    networkProxy: AgentNetworkProxy | undefined,
    deliveryCompute: ComputeDriver | undefined,
  ) {
    const gatewayOwner = await settings.authorizeBindings(
      state,
      principalId,
      namespaceId,
      bindings ?? {},
    );
    if (deliveryCompute && gatewayOwner !== undefined) {
      dependencies.requireGatewaySourceDelivery(gatewayOwner, deliveryCompute);
    }
    await dependencies.authorizeNetworkProxySource(principalId, namespaceId, networkProxy, (id) =>
      state.credentialSources.lockCredentialSource(namespaceId, id),
    );
    if (harnessAuth === null || harnessAuth.method === "runtime") {
      throw new ScopeViolationError(
        "Agent provisioning requires dedicated Harness authentication.",
      );
    }
    if (harnessAuth.method === "codex_pat") {
      if (harnessAuth.source.namespaceId !== namespaceId) {
        throw new SecretBindingValidationError(SERVICE_ACCOUNT_CROSS_NAMESPACE);
      }
      await authority.authorize(principalId, "read", {
        kind: "service_account",
        namespaceId,
        id: harnessAuth.source.id,
      });
      await exactServiceAccount(state, namespaceId, harnessAuth.source.id);
      throw new ResourceStateConflictError(ISSUED_ACCOUNT_SOURCE_REQUIRED);
    }
    return harnessOperations.authorizeModelSource(
      state,
      principalId,
      namespaceId,
      harnessAuth.sourceId,
    );
  }

  return {
    ...createGatewayImportProducer(dependencies, authorizeProvisioningRequest),
    provisionAgent,
    getAgentProvisioning,
    retryAgentProvisioning,
    authorizeProvisioningRecord,
  };
}
