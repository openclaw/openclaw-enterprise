import { createChannelProviders } from "../../apps/controller/src/drivers/channel/index.ts";
import { channelEgressOptions } from "../helpers/channel-egress.ts";
import {
  callbackGatewayFixture,
  workspaceSetupFixture,
} from "../helpers/kubernetes-workspace-setup.ts";
import {
  openShellPolicyOptions,
  openShellPolicySandbox,
} from "../helpers/kubernetes-openshell-network-policy.ts";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import { runOpenClawRuntimeHelper } from "../helpers/plugin-runtime.ts";
import {
  admitRepositoryNetworkPolicy,
  ConfigurationValidationError as SharedConfigurationValidationError,
} from "../../packages/contracts/src/index.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { inflateRawSync } from "node:zlib";
import { requestFailure } from "../../apps/controller/src/http/errors.ts";
import { nodeProgramArguments } from "../../apps/controller/src/drivers/compute/node-program.ts";
import { ANY_EXECUTABLE, admitLoggingConfiguration } from "../../packages/contracts/src/index.ts";
import {
  createKubernetesComputeDriver,
  KubernetesComputeDriver,
  kubernetesNamespaceName,
  kubernetesGatewayNamespaceName,
  sameStagedDriverAcrossConfiguration,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  NETWORK_PROFILE_LABEL,
  ORDINARY_NETWORK_PROFILE,
} from "../../apps/controller/src/drivers/compute/kubernetes/resources/network.ts";
import {
  ActivationPendingError,
  ConfigurationHarnessError,
  DependencyUnavailableError,
  SandboxGatewayUnavailableError,
  SandboxPodQuotaExceededError,
  SandboxWorkspaceSetupRefusedError,
  TransientDependencyError,
} from "../../packages/occ/src/index.ts";
import {
  ConfigurationFailure,
  RevisionGatewayConfigurationError,
} from "../../apps/controller/src/drivers/compute/configuration-failure.ts";
import { prepareComputeRevision } from "../../packages/occ/src/deployment-revision.ts";
import { withYieldingComputeStop } from "../../apps/controller/src/drivers/compute/operation-context.ts";
import {
  OwnershipFailure,
  RevisionSnapshotConflict,
} from "../../apps/controller/src/drivers/compute/ownership-failure.ts";
import { bundledImage } from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import {
  decodeReplacementRuntime,
  encodeReplacementRuntime,
} from "../../apps/controller/src/drivers/compute/kubernetes/replacement-runtime.ts";
import { fixtureRelease } from "../helpers/inspected-workspace-release.ts";
import { backendFor } from "../integration/sandbox-driver-openshell-fixture.ts";
import { buildSandboxInstallation } from "../integration/sandbox-driver-installation-fixture.ts";
import { workspaceGatewayClient } from "../integration/sandbox-workspace-gateway-fixture.ts";
import { storedSandbox } from "../integration/sandbox-driver-gateway-response-fixture.ts";
import {
  harnessService,
  runtimeSandboxFixture,
} from "../integration/sandbox-driver-startup-orchestration.ts";
import { completeWorkspaceRevision } from "../integration/sandbox-driver-revision-fixture.ts";
import { FlakyConfigurationCoreV1Api } from "../helpers/kubernetes-configuration-core.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import {
  boxCluster,
  selection as stockBoxSelection,
  stagedStockFixture,
  stockDeploymentCandidate,
} from "../fixtures/strands-box.ts";
import { providerEndpointFixture } from "../fixtures/kubernetes-provider-endpoint.mjs";
import {
  KubernetesObjectApi,
  createConfiguration,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import {
  githubCheckStatusReadRequests,
  githubPullRequestCreationRequest,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { openShellRepositoryCredentialRequests } from "../../apps/controller/src/drivers/credential-proxy/openshell/repository-policy.ts";
import { resolveModelCredentialPreset } from "../../apps/controller/src/composition/model-credential-presets.ts";
import { inspectOpenShellCodexCommand } from "../fixtures/openshell-codex-command.ts";
import { createCodexStartup, login, probe } from "../fixtures/codex-native-startup.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { harnessTlsFixture } from "../helpers/harness-tls.ts";
import { conformanceKubeconfig } from "../helpers/kubernetes-compute.ts";
import {
  DEDICATED_OPENCLAW_SANDBOX_REQUIRED,
  EMBEDDED_API_KEY_REQUIRED,
  unsupportedChannelRefusal,
  unboundReferenceRefusal,
  unreadableSlackTokenRefusal,
  unsubstitutedFallbackRefusal,
  unsubstitutedReferenceRefusal,
} from "../helpers/refusal-text.mjs";
import {
  startupSource,
  tenant,
  apiKeyAuth,
  embeddedAuth,
  authContext,
  preparedAuth,
  options,
  digest,
  gatewayRouting,
  routedGatewayConfiguration,
  routedOptions,
  routedRevision,
  admitRevisionHarness,
  labelSelectorLabels,
  selectorMatches,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import {
  providerReadinessFixture,
  supervisorPeerLabels,
} from "../fixtures/kubernetes-provider-readiness.mjs";
import { writeSafeKubeconfig, writeUnsafeKubeconfigs } from "../helpers/unsafe-kubeconfigs.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";
import {
  createDedicatedDeployEnrollmentFixture,
  createDedicatedDeployKubernetesFixture,
  nativeHarnessResource,
  nativeSandboxIdentity,
  nativeSandboxRevision,
  readyNativeHarnessPod,
  recordingNativeSandbox,
  refusingNativeSandbox,
} from "./kubernetes-dedicated-deploy-fixture.ts";
import {
  checkPendingScheduling,
  checkImagePullFailure,
  checkCrashLoopFailure,
  checkFullNamespacePodQuota,
  checkQuotaWorkloadTopology,
} from "./kubernetes-workload-pending-cases.ts";
import {
  checkAccountLoginProviderIsolation,
  checkExplicitCodexProviderProjection,
  checkNonPrimaryModelQualification,
  checkStandaloneSearchOptIn,
} from "./kubernetes-codex-endpoint-preparation-cases.ts";
import {
  checkEmbeddedGatewayRetirement,
  checkGatewayRetirement,
} from "./kubernetes-gateway-retirement-case.ts";
import {
  checkStartupPluginInitialization,
  checkUpgradeRemovesSetupCode,
  checkInitialPairingWait,
  checkBoundedPairingAcrossPasses,
  checkPairingCompletesInFirstReadyPass,
  checkPairingBudgetCarryover,
  checkIndependentAgentPairing,
  checkPairingYieldsToDueWork,
} from "./kubernetes-workspace-node-delivery-cases.ts";
import {
  checkFirstDeployWorkloadStarts,
  checkPendingManifestRechecks,
  checkTerminatingHarnessSecretAvoidsReplace,
  checkActivationAwaitsPreparedNode,
  checkBoundedAcknowledgementAcrossActivations,
  checkAcknowledgementYieldsToDueWork,
  checkActivationReportsGatewayRejection,
  checkActivationWithoutStatusProxy,
} from "./kubernetes-workspace-node-activation-cases.ts";
import { createEmbeddedReplacementKubernetesFixture } from "./kubernetes-embedded-replacement-fixture.ts";
import {
  checkCodexImportedSkills,
  checkCodexImportedDelivery,
  checkManagedReleaseDelivery,
  stagedManagedRelease,
  managedSandbox,
  nativeModelAdmission,
} from "./kubernetes-managed-release-cases.ts";
import { checkChannelPolicyDiagnostic } from "./kubernetes-channel-policy-diagnostic-case.ts";
import {
  checkGatewayCredentialBindings,
  checkGatewayCredentialAggregateLimit,
  checkDedicatedModelCredentialPreparation,
  checkExactAccountTokenEgress,
  checkPodModelCredentialPlacement,
  checkStoppedRevisionCredentialCleanup,
} from "./kubernetes-credential-delivery-cases.ts";
import {
  checkDedicatedPredecessorPolicyRetirement,
  checkGatewayToolPolicyAdmission,
  checkLifecycleCleanupFailurePrecedence,
  checkNeverServedGatewayRepair,
  checkOpenShellPolicyRetirement,
  checkOpenShellSupervisorGatewayIsolation,
  checkServingPredecessorGrants,
  checkStoredGatewayToolPolicyMaintenance,
  checkWorkspaceNodePolicyMaintenance,
} from "./kubernetes-cutover-policy-cases.ts";
import { checkEmbeddedStartupProbe } from "./kubernetes-embedded-startup-cases.ts";
import {
  checkGatewaySnapshotSize,
  checkOpenClawConfigurationEnvironmentPin,
  enforceDedicatedGatewayToolAllowlist,
  gatewayAuditTarget,
  preserveSlackReplyModesAndNativeOverrides,
  refuseGatewayBreakersBeforeDedicatedCutover,
  rejectPluginEntryKeyVariants,
  rejectUnmanagedGatewayPasswordDuringPreparation,
  retainEarlierCodexPluginRuntimeConfigMap,
  validatePluginSecretInputs,
} from "./kubernetes-gateway-configuration-cases.ts";
import {
  checkCandidateGatewayReplacement,
  checkDedicatedHarnessServiceCutover,
  checkGatewayRolloutReadiness,
  checkGatewayWriteRaces,
  checkLegacyHarnessServiceDeactivation,
  checkOtherModeRuntimeRetirement,
  checkSurvivingDedicatedPredecessor,
} from "./kubernetes-gateway-replacement-cases.ts";
import {
  checkActivationPolicyNamespace,
  checkGatewayEndpointsAndRoutes,
  checkGatewayRoutingNameLimits,
  checkHarnessRoutingHostnames,
  checkHarnessRoutingSettings,
  checkHttpCompletionResolution,
  checkKubernetesConfigurationRequirements,
  checkMcpAppsListenerPorts,
  checkNativeGatewayListenerPorts,
  checkNetworkPolicyPeerNamespaces,
  checkPeerAndNodeSelectors,
  checkPodFacingGatewayListeners,
  checkRenderedGatewaySettingsAdmission,
  checkPublicRoutingDomains,
  checkSandboxPreviewRouting,
  checkSandboxRoutingDomainLimits,
  checkTrustedProxyIdentities,
  checkTrustedProxyProvisioningAdmission,
  twoClusterOptions,
} from "./kubernetes-gateway-routing-cases.ts";
import {
  bindAnthropicModelCredentials,
  enforceHarnessModelProvider,
  enforceImmutableImagePolicy,
  rejectModelCredentialHeadersAndRequestAuth,
  rejectRemovedModelProviderOptions,
  rejectRetiredOAuthHarnessAuthentication,
  rejectUnrenderableCodexSettings,
  rejectUppercaseImageRepository,
  renderDedicatedCodexSeccompProfile,
  validateDedicatedCodexModelEndpoint,
  validateFilledPresetHeaderNames,
  validateHarnessAuthenticationMethod,
  validateNativeOpenClawSessionCapacity,
  validateProjectedServicePrincipalTokens,
} from "./kubernetes-model-admission-cases.ts";
import {
  adoptedSplitLayoutNamespaces,
  checkAdoptedSplitLayoutPlacement,
  checkAdoptedSplitLayoutResolution,
  checkDedicatedHarnessPlacementAdmission,
  checkDedicatedRuntimeWorkspaceTransport,
  checkExternalNamespaceOwnership,
  checkNamespaceNames,
  checkSharedTenantPreparationOwnership,
  checkSharedWorkspaceClaimOwnership,
  namespaceListClient,
} from "./kubernetes-namespace-placement-cases.ts";
import {
  checkSandboxCleanupBeforeNamespaceDeletion,
  checkNamespaceDeletionPermissionHint,
  checkNeverReadyNamespaceDeletion,
  checkRepositoryWorkloadPermissionHint,
  checkBrokerIngressDenialHasNoTenantHint,
  checkExistingNamespaceAdoption,
  checkAdoptedNamespaceOrphanTeardown,
} from "./kubernetes-namespace-teardown-cases.ts";
import {
  ORDINARY_PROFILE,
  ORDINARY_PROFILE_LABEL,
  UNAPPROVED_PROFILES,
  checkDetachedProfileSelectors,
  checkExactModelAndHarnessRoutes,
  checkPreProfileEmbeddedModelEgress,
  checkPreProfileGatewayUpgrade,
  checkPreProfileNamespaceGrants,
  checkProfileReadiness,
  checkSandboxPreviewIngressProfile,
  checkWorkloadTemplateProfiles,
  checkWorkspaceNodePolicyNarrowing,
  profileNetworkDriver,
  profileNetworkRevision,
  profileNetworkWorkload,
  withProfile,
} from "./kubernetes-network-profile-cases.ts";
import {
  checkCachedRuntimeFailureObservation,
  checkDiagnosticsIngressWithoutPlugins,
  checkPreparationGatewayFailure,
  checkPreparationTimeoutAndApiStatuses,
  checkPreparedNativeRuntimeReadback,
  checkPrivateRuntimeDiagnostics,
  checkPrivateSecretWriteApiAnswers,
  checkPrivateSecretWriteTransportFailures,
  checkProviderFencedRuntimeStatus,
  checkRuntimeDiagnosticTimestampsAndPodRace,
  checkRuntimeStatusReplacementPod,
} from "./kubernetes-private-runtime-diagnostic-cases.ts";
import {
  checkKubernetesReadRetryAfter,
  checkKubernetesRetryOwnerCancellation,
  checkMalformedProviderPodObservations,
  checkProviderActivationBeforeRouting,
  checkProviderReadinessErrorsAndCancellation,
} from "./kubernetes-provider-observation-cases.ts";
import * as providerObservation from "./kubernetes-provider-observation-cases.ts";
import {
  checkCountedQuotaPrecision,
  checkGatewayAndHarnessStorage,
  checkGatewayStorageCapacity,
  checkGatewayStorageClassNames,
  checkGatewayStoragePlacement,
  checkRequiredGatewayStorageClass,
  checkRequiredResourceFields,
  checkResourceQuantityDiagnostics,
  checkResourceRequestLimits,
  checkSignedResourceQuantities,
  checkTransportSecretPrefix,
} from "./kubernetes-resource-storage-cases.ts";
import {
  checkContainmentRetirementRetry,
  checkContainmentStopOrder,
  checkForeignWorkloadPodRefusal,
  checkGatewayDrainYield,
  checkManagedLabeledSandboxStopRefusal,
  checkManagedLabeledSandboxAdoptedNamespace,
  checkProviderStopTermination,
  checkRefusedCandidateStopOrder,
  checkStopPreservesReplacement,
  checkStopRetainsAgentStorage,
  lifecycleNamespaceReads,
} from "./kubernetes-revision-stop-cases.ts";
import {
  assertExecStringsWithinBudget,
  EXEC_STRING_BUDGET,
  checkEmbeddedGatewayRecoveryKey,
  checkEmbeddedMainRosterWorkspace,
  checkLinuxProgramLoader,
  checkProductionExampleWorkloadResources,
  checkRenderedExecStringBudget,
  checkRuntimeImageProvenance,
  checkRuntimeProgramComments,
  containerProgram,
} from "./kubernetes-workload-program-cases.ts";
import {
  checkCallerSelectedHookRefusal,
  checkPrivateWorkspaceDeliveryRefusals,
  checkSandboxWorkspaceSetupRefusals,
  checkWorkspaceInitializerRetryEvidence,
  checkWorkspaceInitializerTimestamps,
  checkWorkspaceSetupInputRefusals,
} from "./kubernetes-workspace-delivery-cases.ts";
import {
  checkActivationWorkspaceNodeRefusals,
  checkAgentScopedWorkspaceNodeIdentity,
  checkEnrolledWorkspaceNodePreservation,
  checkExpiredWorkspaceNodeSetup,
  checkLegacyWorkspaceNodeRetirement,
} from "./kubernetes-workspace-node-cases.ts";
import {
  checkGatewayPrivateStateClaimOwnership,
  checkHarnessWorkspaceClaimOwnership,
  checkReadOnlyWorkspacePreparation,
  checkWorkspacePreparation,
} from "./kubernetes-workspace-storage-cases.ts";

const { context: contextName } = conformanceKubeconfig;
test(
  "Kubernetes peer Pod selectors and node selectors reject labels the API refuses before provisioning",
  checkPeerAndNodeSelectors,
);

test("repository capability admits only configured Compute-owned native topologies", () => {
  const configured = options({
    runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    network: {
      ...options().network,
      repositoryCredentials: {
        namespace: "repository-service",
        podLabels: { app: "repository" },
        port: 8443,
      },
    },
  });
  const driver = new KubernetesComputeDriver(configured);
  const dualCluster = new KubernetesComputeDriver({
    ...configured,
    gatewayRouting: {
      hostname: "gateway.example.test",
      gatewayName: "gateway",
      gatewayNamespace: "system",
      envoyNamespace: "envoy",
    },
    network: Object.fromEntries(
      Object.entries(configured.network).filter(([key]) => key !== "gatewayClients"),
    ),
    executionCluster: {
      authentication: {
        mode: "kubeconfig",
        kubeconfigPath: "/fixture/execution",
        context: "execution",
      },
      harnessRouting: {
        hostname: "harness.example.test",
        gatewayName: "harness",
        gatewayNamespace: "system",
        envoyNamespace: "envoy",
      },
      network: {
        dns: configured.network.dns,
        harnessEndpointCidrs: ["192.0.2.2/32"],
        gatewayEndpointCidrs: ["192.0.2.1/32"],
        pluginStatusProxySourceCidrs: ["192.0.2.2/32"],
      },
    },
  });
  assert.throws(
    () => dualCluster.validateRepositoryCredentialSupport(),
    /not supported by the experimental two-cluster profile/,
  );
  for (const [id, mode] of [
    ["openclaw", "embedded"],
    ["codex", "dedicated"],
  ]) {
    const harness = { id, mode, version: "1.0.0" };
    assert.doesNotThrow(() => driver.validateRepositoryCredentials(harness));
    assert.throws(
      () => driver.validateRepositoryCredentials(harness, "selected-sandbox"),
      /without a SandboxDriver/,
    );
    // Each Driver misses one prerequisite: a runtime, the credential endpoint, or the
    // absence of a SandboxDriver.
    const { runtime: _runtime, ...withoutRuntime } = configured;
    const unsupported = {
      message:
        "Repository credentials require a configured Kubernetes runtime and credential endpoint without a SandboxDriver.",
    };
    assert.throws(
      () => new KubernetesComputeDriver(withoutRuntime).validateRepositoryCredentials(harness),
      unsupported,
    );
    assert.throws(
      () =>
        new KubernetesComputeDriver({
          ...configured,
          network: options().network,
        }).validateRepositoryCredentials(harness),
      unsupported,
    );
    const sandboxDriver = { id: "sandbox", implementation: "sandbox", capability: "sandbox" };
    assert.throws(
      () =>
        new KubernetesComputeDriver(configured, { sandboxDriver }).validateRepositoryCredentials(
          harness,
        ),
      { code: "SANDBOX_REPOSITORY_RECIPIENT_UNVERIFIED" },
    );
  }
  for (const [id, mode] of [
    ["codex", "embedded"],
    ["openclaw", "dedicated"],
    ["unknown", "dedicated"],
    ["codex", "unknown"],
  ]) {
    assert.throws(() => driver.validateRepositoryCredentials({ id, mode, version: "1.0.0" }), {
      message:
        "Repository credentials require an embedded OpenClaw or dedicated Codex Kubernetes runtime.",
    });
  }
});

test(
  "gateway readiness waits for the updated replica to replace the old ready pod",
  checkGatewayRolloutReadiness,
);

test(
  "Kubernetes namespace names are deterministic, DNS-safe, distinct, and OpenShell-routable",
  checkNamespaceNames,
);

test(
  "workspace node identity is Agent-scoped and only Agent deletion removes it",
  checkAgentScopedWorkspaceNodeIdentity,
);

function teamsOptions(overrides = {}) {
  return routedOptions({
    ...overrides,
    gatewayRouting: {
      ...gatewayRouting,
      public: { domains: [{ hostname: "callbacks.example.test", purpose: "channels" }] },
    },
  });
}

test(
  "retiring an upgraded revision removes its legacy node Secret and keeps the Agent node",
  checkLegacyWorkspaceNodeRetirement,
);

test(
  "preparation preserves an enrolled workspace node after its setup expires",
  checkEnrolledWorkspaceNodePreservation,
);

test(
  "preparation records an expired setup's redeemed device and renews only unredeemed setups",
  checkExpiredWorkspaceNodeSetup,
);

test(
  "dedicated runtime rejects missing workspace transport before cluster access",
  checkDedicatedRuntimeWorkspaceTransport,
);

// Preparation refused these Installation settings only after a dedicated deployment stopped
// its predecessors (finding 2349). Embedded and channel-runtime Installations need none of
// them, so startup accepts them and deployment admission names the setting.
test(
  "deployment admission refuses a dedicated Harness the Installation cannot place",
  checkDedicatedHarnessPlacementAdmission,
);

test(
  "activation refuses a missing or foreign workspace node before changing the serving Gateway",
  checkActivationWorkspaceNodeRefusals,
);

// A first dedicated Codex deploy with plugins, workspace node enrollment and
// gateway routing. Only transport observations are faked; startup order and
// readiness come from the real driver.
//
// With `clock` ({ now }), enrollment waits are simulated on that fake clock: an
// observation advances it by its whole wait, or to `state.pairAtMs` if the node
// pairs within the wait, and never sleeps.
function dedicatedFirstDeployFixture({
  statusProxy = true,
  namespace = kubernetesNamespaceName(tenant.id),
  clock,
  delay,
  modelEndpoint,
  modelProtocol = "openai-responses",
  standaloneWebSearch,
  nativeOpenClawSessionCapacity,
  sandboxDriver,
  openShellGit,
  credentialDeliveryRegistration,
  images,
  servicePrincipalCredentials,
  network,
  context,
  splitCluster = false,
  executionClusterCa,
  gatewayRuntimeAudit,
  gatewayRuntimeAuditTarget,
  gatewayTracing,
  lookupGatewayExtension,
  revision: revisionOverrides = {},
} = {}) {
  const { state, nodeEnrollment } = createDedicatedDeployEnrollmentFixture(clock);
  const driver = new KubernetesComputeDriver(
    routedOptions({
      ...(images === undefined ? {} : { images }),
      ...(servicePrincipalCredentials === undefined ? {} : { servicePrincipalCredentials }),
      ...(splitCluster
        ? {
            executionCluster: {
              ...twoClusterOptions().executionCluster,
              ...(executionClusterCa === undefined ? {} : { caBundle: executionClusterCa }),
            },
          }
        : {}),
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        ...(nativeOpenClawSessionCapacity === undefined ? {} : { nativeOpenClawSessionCapacity }),
        ...(modelEndpoint === undefined
          ? {}
          : {
              modelProvider: {
                protocol: modelProtocol,
                baseUrl: modelEndpoint,
                ...(standaloneWebSearch === undefined
                  ? {}
                  : { supportsStandaloneWebSearch: standaloneWebSearch }),
              },
            }),
      },
      // The API server proxy can reach private status, so activation reads the
      // node OpenClaw applied.
      ...(statusProxy || network !== undefined
        ? {
            network: {
              ...(statusProxy && { pluginStatusProxySourceCidrs: ["192.0.2.20/32"] }),
              ...network,
            },
          }
        : {}),
    }),
    {
      sandboxDriver,
      ...(openShellGit === undefined ? {} : { openShellGit }),
      credentialDeliveryRegistration,
      nodeEnrollment,
      gatewayTracing,
      lookupGatewayExtension,
      ...(gatewayRuntimeAudit === undefined
        ? {}
        : {
            gatewayRuntimeAudit: { exists: async () => false, ...gatewayRuntimeAudit },
            gatewayRuntimeAuditTarget,
          }),
    },
  );
  if (clock === undefined) {
    // Short enough for tests; long enough that a pass sees a node pairing within it.
    driver.workspaceNodePairingWaitMs = 60;
  } else {
    driver.now = () => clock.now;
  }
  if (delay !== undefined) {
    driver.delay = delay;
  }
  const revision = routedRevision(driver, {
    plugins: {
      driver: { id: "codex-plugin", implementation: "occ/codex-plugin" },
      plugins: {
        "codex-plugin:example": { enabled: true, toolDefaults: { approval: "provider_default" } },
      },
    },
    ...revisionOverrides,
  });
  const operatorSuppliedConfiguration = {
    ...revision.configuration,
    gateway: {
      bind: "lan",
      auth: { trustedProxy: { requiredHeaders: ["x-real-ip"], allowLoopback: false } },
    },
  };
  revision.configuration = admitLoggingConfiguration(operatorSuppliedConfiguration, "info");
  const gatewayName = `gateway-${digest(revision.agentId)}`;
  const agentName = `agent-${digest(revision.agentId)}-rev-${digest(revision.id)}`;
  const gatewayNamespace = splitCluster ? kubernetesGatewayNamespaceName(tenant.id) : namespace;
  const transportOptions = { gatewayName, state, revision, sandboxDriver, clock };
  const execution = createDedicatedDeployKubernetesFixture(
    { ...transportOptions, namespace },
    (save) => {
      const executionNamespace = splitCluster
        ? driver.manifest("v1", "Namespace", namespace, { namespaceId: tenant.id })
        : driver.gatewayNamespaceManifest({ namespaceId: tenant.id });
      executionNamespace.metadata.name = namespace;
      if (namespace !== kubernetesNamespaceName(tenant.id)) {
        executionNamespace.metadata.annotations["openclaw.dev/namespace-lifecycle"] = "external";
      }
      save({ ...executionNamespace, status: { phase: "Active" } });
      for (const target of [
        { name: namespace, plane: "execution" },
        ...(splitCluster ? [] : [{ name: namespace, plane: "control" }]),
      ]) {
        for (const policy of driver.networkPolicies({ namespaceId: tenant.id }, target)) {
          save(policy);
        }
      }
    },
  );
  const gateway = splitCluster
    ? createDedicatedDeployKubernetesFixture(
        { ...transportOptions, namespace: gatewayNamespace },
        (save) => {
          save({
            ...driver.gatewayNamespaceManifest({ namespaceId: tenant.id }),
            status: { phase: "Active" },
          });
          for (const policy of driver.networkPolicies(
            { namespaceId: tenant.id },
            { name: gatewayNamespace, plane: "control" },
          )) {
            save(policy);
          }
        },
      )
    : execution;
  const transport = driver.manifest(
    "v1",
    "Secret",
    `transport-${digest(revision.agentId)}`,
    { namespaceId: tenant.id, agentId: revision.agentId },
    { name: gatewayNamespace, plane: "control" },
  );
  gateway.save({
    ...transport,
    type: "Opaque",
    metadata: { ...transport.metadata, uid: "transport-uid", resourceVersion: "1" },
    data: { "app-server-token": Buffer.from("test-transport").toString("base64") },
  });
  const { objects, templates, key, save, read, clients, podPatches, markReady } = execution;
  driver.apiClients = Promise.resolve(gateway.clients);
  if (splitCluster) {
    driver.executionApiClients = Promise.resolve(clients);
  }
  const prepare = () => driver.prepareRevision(revision, context ?? authContext(revision));
  return {
    state,
    driver,
    revision,
    context,
    namespace,
    gatewayName,
    gatewayNamespace,
    gateway,
    agentName,
    objects,
    templates,
    podPatches,
    clients,
    key,
    save,
    read,
    prepare,
    markReady,
    markWorkloadsReady() {
      markReady(agentName);
      gateway.markReady(gatewayName);
    },
  };
}

function gatewayAuditSecretName(revision) {
  return `runtime-audit-${createHash("sha256")
    .update(JSON.stringify([revision.agentId, revision.id]))
    .digest("hex")
    .slice(0, 24)}`;
}

test(
  "Gateway admission and creation enforce the 1 MiB rendered ConfigMap limit",
  checkGatewaySnapshotSize,
);

test("dedicated Gateway pins inline Platform modules through admission, projection and repair", async (t) => {
  const source = 'export default function register(api) { api.logger.info("café") }\n';
  const sha256 = digest(source, 64);
  const extensions = ["report-a", "report-b"].map((id) => ({ id, sha256 }));
  const id = "reports";
  const manifest = { version: 1, destinations: [], gateway: { extensions } };
  const registration = { id, manifestPath: "/etc/oce/platform/reports.yaml" };
  const input = { id, registration, implementation: "kubernetes-manifest-v1", manifest };
  let installed = source;
  const tracing = {
    sampleRate: 0.25,
    receiver: {
      namespace: "telemetry",
      service: "collector",
      port: 4318,
      podLabels: { app: "collector" },
    },
  };
  const reserved = ["slack", "google-gemini-cli", "minimax-portal", "minimax-portal-auth"];
  const lookupGatewayExtension = (registrationId, extensionId, hash) =>
    [id, "another"].includes(registrationId) &&
    (reserved.includes(extensionId) || extensions.some((e) => e.id === extensionId)) &&
    hash === sha256
      ? installed
      : undefined;
  const fixture = dedicatedFirstDeployFixture({
    gatewayTracing: { ...tracing, ca: "test-collector-ca" },
    lookupGatewayExtension,
  });
  const { driver, gateway, gatewayName } = fixture;
  const platform = await driver.admitPlatform(tenant.id, [input]);
  const configuration = {
    ...fixture.revision.configuration,
    gateway: {
      auth: {
        ...fixture.revision.configuration.gateway.auth,
        password: { source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" },
      },
    },
    messages: { responsePrefix: "" },
  };
  const revision = { ...fixture.revision, configuration, platform };
  const context = {
    ...authContext(revision),
    platform: [{ registrationId: id, manifest }],
    async authorizePlatform() {},
  };
  const preflight = () => driver.admitPlatform(tenant.id, platform, revision);
  const prepare = () => driver.prepareRevision(revision, context);
  driver.validatePlatform(revision);
  driver.admitRevision(revision);
  assert.throws(
    () => driver.validatePlatform({ ...revision, gatewayManagedMode: false }),
    /gatewayManagedMode/,
  );
  assert.throws(
    () => driver.validatePlatform({ ...revision, configuration: fixture.revision.configuration }),
    /gateway.auth.password/,
  );
  // OpenClaw merges aliases into their canonical entry. Adding an enabled
  // alias must not override a disabled plugin or shadow an implicit one.
  for (const plugin of reserved) {
    const shadow = await driver.admitPlatform(tenant.id, [
      {
        ...input,
        manifest: { ...manifest, gateway: { extensions: [{ id: plugin, sha256 }] } },
      },
    ]);
    const plugins = { entries: { google: { enabled: false }, minimax: { enabled: false } } };
    const candidate = {
      ...revision,
      configuration: { ...configuration, plugins },
      platform: shadow,
    };
    assert.throws(
      () => driver.validatePlatform(candidate),
      /conflicts with the Gateway plugin configuration/,
    );
  }
  const other = {
    ...input,
    id: "another",
    registration: { id: "another", manifestPath: "/etc/oce/platform/another.yaml" },
  };
  const duplicate = await driver.admitPlatform(tenant.id, [other]);
  assert.throws(
    () => driver.validatePlatform({ ...revision, platform: [...platform, ...duplicate] }),
    ConfigurationFailure,
  );
  for (const plugins of [
    { deny: [" REPORT-A "] },
    { entries: { "report-a": { enabled: false } } },
    { load: { paths: ["/runtime-state/extensions/report-a"] } },
    // The manifest inside "reporting" can still declare the ID "report-a".
    { load: { paths: ["/opt/trusted/reporting"] } },
  ]) {
    assert.throws(
      () => driver.validatePlatform({ ...revision, configuration: { ...configuration, plugins } }),
      ConfigurationFailure,
    );
  }
  // An Installation can require a bundled plugin that the Agent denies.
  // Refuse the conflict on both sides of the deployment queue before handoff.
  const deniedTrace = {
    ...revision,
    configuration: { ...configuration, plugins: { deny: ["diagnostics-otel"] } },
  };
  const traceRemedy =
    "Installation tracing requires the diagnostics-otel Gateway plugin. Enable plugins, enable diagnostics-otel and remove it from plugins.deny.";
  assert.throws(
    () => driver.admitRevision(deniedTrace),
    (error) => {
      assert.ok(error instanceof ConfigurationHarnessError);
      const response = requestFailure(error);
      assert.equal(response.status, 400);
      assert.equal(response.code, "INVALID_REQUEST");
      assert.equal(response.message, traceRemedy);
      return true;
    },
  );
  await assert.rejects(driver.admitPlatform(tenant.id, platform, deniedTrace), {
    message: traceRemedy,
  });
  for (const plugins of [
    { deny: [" DIAGNOSTICS-OTEL "] },
    { entries: { "diagnostics-otel": { enabled: false } } },
  ]) {
    const disabled = { ...revision, configuration: { ...configuration, plugins } };
    assert.throws(() => driver.admitRevision(disabled), { message: traceRemedy });
    await assert.rejects(driver.admitPlatform(tenant.id, platform, disabled), {
      message: traceRemedy,
    });
  }
  // Ordinary revisions still report this conflict during preparation.
  const ordinary = { ...deniedTrace, platform: [] };
  driver.admitRevision(ordinary);
  await assert.rejects(driver.prepareRevision(ordinary, authContext(ordinary)), {
    message: traceRemedy,
  });
  // Other rendering errors can include submitted field names. Keep those private.
  const auth = { ...configuration.gateway.auth, "private-field": "invalid" };
  assert.throws(
    () =>
      driver.admitRevision({ ...revision, configuration: { ...configuration, gateway: { auth } } }),
    {
      name: "ConfigurationHarnessError",
      message: "Cannot render the Gateway extension configuration.",
    },
  );
  // A Worker with stale or missing source must refuse handoff before writing a Deployment.
  for (const missingOrStale of [source.trimEnd(), undefined]) {
    installed = missingOrStale;
    await assert.rejects(preflight(), ConfigurationFailure);
  }
  assert.equal(gateway.templates.length, 0);
  installed = source;
  assert.deepEqual(await preflight(), platform);
  await prepare();
  const pod = gateway.read("Deployment", gatewayName).spec.template.spec;
  const config = pod.volumes.find(({ name }) => name === "openclaw-configuration").configMap;
  const snapshot = gateway.read("ConfigMap", config.name);
  const key = "extension-" + sha256;
  assert.equal(snapshot.immutable, true);
  assert.equal(snapshot.data[key], source);
  assert.deepEqual(JSON.parse(snapshot.data["trace-settings.json"]), tracing);
  assert.equal(snapshot.data["trace-ca.pem"], "test-collector-ca");
  assert.equal(
    JSON.parse(snapshot.data["openclaw.json"]).diagnostics.otel.tracesEndpoint,
    "https://collector.telemetry.svc:4318/v1/traces",
  );
  assert.ok(!snapshot.data["openclaw.json"].includes("café"));
  assert.ok(!config.items.some((item) => item.key === key));
  const harness = fixture.read("Deployment", fixture.agentName).spec.template.spec;
  assert.ok(!harness.volumes.some((volume) => volume.configMap?.name === config.name));
  assert.ok(!JSON.stringify([pod, harness, revision]).includes("café"));

  // Tracing and modules share the same budget. Two IDs share one UTF-8 source.
  const remaining = Object.values(snapshot.data).reduce(
    (bytes, value) => bytes - Buffer.byteLength(value),
    1_048_576,
  );
  const replacement = (length) => ({
    ...revision,
    id: "revision-routed-2",
    revision: 2,
    configuration: { ...configuration, messages: { responsePrefix: "x".repeat(length) } },
  });
  const exact = replacement(remaining);
  const oversized = replacement(remaining + 1);
  driver.admitRevision(exact);
  assert.throws(() => driver.admitRevision(oversized), /Gateway ConfigMap exceeds 1 MiB/);

  // A Worker can enable tracing after the API queued a replacement without it.
  // Its preflight must size the full projection before stopping the serving revision.
  const untraced = dedicatedFirstDeployFixture({ lookupGatewayExtension });
  const queued = prepareComputeRevision(untraced.driver, oversized);
  assert.deepEqual(await driver.admitPlatform(tenant.id, platform, exact), platform);
  await assert.rejects(
    driver.admitPlatform(tenant.id, platform, queued),
    /Gateway ConfigMap exceeds 1 MiB/,
  );
  await checkExtensionStaging(t, pod, snapshot, extensions, source);

  // An older rendering fit before Compute added the default LAN binding.
  // Repair must use its stored trace settings and source, even on a different Worker.
  installed = source + "// changed\n";
  const previous = JSON.parse(snapshot.data["openclaw.json"]);
  delete previous.gateway.bind;
  previous.messages = oversized.configuration.messages;
  const retained = { ...snapshot.data, "openclaw.json": JSON.stringify(previous) };
  const prior = { ...revision, configuration: oversized.configuration };
  untraced.gateway.save({ ...snapshot, data: retained });
  assert.deepEqual(await untraced.driver.admitPlatform(tenant.id, platform, prior), platform);
  await untraced.driver.prepareRevision(prior, context);
  assert.deepEqual(untraced.gateway.read("ConfigMap", config.name).data, retained);
  const repaired = untraced.gateway.read("Deployment", gatewayName).spec.template;
  assert.equal(repaired.metadata.labels["openclaw.dev/trace-export"], "enabled");

  const unexpectedKey = "extension-" + digest(installed, 64);
  for (const data of [
    { ...retained, [key]: installed },
    { ...retained, [unexpectedKey]: installed },
    { "openclaw.json": retained["openclaw.json"] },
  ]) {
    gateway.save({ ...snapshot, data });
    await assert.rejects(preflight(), ConfigurationFailure);
  }
  // Only matching installed bytes can rebuild a missing revision snapshot.
  assert.ok(gateway.objects.delete(gateway.key("ConfigMap", config.name)));
  await assert.rejects(preflight(), ConfigurationFailure);
  installed = source;
  assert.deepEqual(await preflight(), platform);
  await prepare();
  assert.deepEqual(gateway.read("ConfigMap", config.name).data, snapshot.data);
});

async function checkExtensionStaging(t, pod, snapshot, extensions, source) {
  const init = pod.initContainers.find(({ name }) => name === "prepare-private-state");
  const gateway = pod.containers.find(({ name }) => name === "gateway");
  const mount = gateway.volumeMounts.find(
    ({ mountPath }) => mountPath === "/runtime-state/extensions",
  );
  assert.equal(mount.subPath, "extensions");
  assert.equal(mount.readOnly, true);
  const projection = init.volumeMounts.find(({ mountPath }) => mountPath === "/runtime-extensions");
  assert.equal(projection.readOnly, true);
  assert.ok(!gateway.volumeMounts.some(({ name }) => name === projection.name));
  const config = pod.volumes.find(({ name }) => name === projection.name).configMap;
  assert.equal(config.name, snapshot.metadata.name);
  assert.deepEqual(
    config.items.map(({ key }) => key),
    ["extension-" + extensions[0].sha256],
  );

  // Run the generated init program with its mounts rooted in a disposable directory.
  const root = await temporaryDirectory(t, "oce-gateway-extensions-");
  let script = inflateRawSync(Buffer.from(init.args.slice(1).join(""), "base64")).toString("utf8");
  for (const { mountPath } of init.volumeMounts) {
    const local = join(root, mountPath);
    await mkdir(local, { recursive: true });
    script = script.replaceAll(mountPath, local);
  }
  const projected = join(root, projection.mountPath, config.items[0].path);
  await writeFile(projected, snapshot.data[config.items[0].key]);
  const run = () =>
    spawnSync(
      process.execPath,
      ["--permission", "--allow-fs-read=" + root, "--allow-fs-write=" + root, "-e", script],
      { encoding: "utf8" },
    );
  const path = join(root, mount.mountPath);
  const retained = join(root, "/runtime-state/home/retained");
  await mkdir(join(root, "/runtime-state/home"), { recursive: true });
  await writeFile(retained, "untouched");
  await mkdir(join(path, "stale"), { recursive: true });
  const staged = run();
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(await readFile(retained, "utf8"), "untouched");
  await assert.rejects(stat(join(path, "stale")), { code: "ENOENT" });
  const mode = async (file) => (await stat(file)).mode & 0o777;
  assert.equal(await mode(path), 0o700);
  for (const { id } of extensions) {
    const dir = join(path, id);
    const module = join(dir, "index.mjs");
    const manifest = join(dir, "openclaw.plugin.json");
    assert.equal(await mode(dir), 0o700);
    assert.equal(await mode(module), 0o400);
    assert.equal(await mode(manifest), 0o400);
    assert.equal(await readFile(module, "utf8"), source);
    assert.partialDeepStrictEqual(JSON.parse(await readFile(manifest, "utf8")), {
      id,
      activation: { onStartup: true },
      configSchema: { type: "object", additionalProperties: false },
    });
  }
  // A retry can rebuild from the same bytes. Reject even a removed final newline.
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
  await writeFile(projected, source.trimEnd());
  const mismatch = run();
  assert.equal(mismatch.status, 1, mismatch.stderr);
  assert.match(mismatch.stderr, /extension digest mismatch/i);
}

test("an audited Gateway keeps its exact immutable document from before conversation capture", async (t) => {
  const fixture = dedicatedFirstDeployFixture({
    gatewayRuntimeAuditTarget: gatewayAuditTarget((await harnessTlsFixture(t)).caBundle),
    gatewayRuntimeAudit: { async register() {}, async remove() {} },
  });
  const { gateway, gatewayName } = fixture;
  await fixture.prepare();
  const pod = gateway.read("Deployment", gatewayName).spec.template.spec;
  const name = pod.volumes.find(({ name }) => name === "openclaw-configuration").configMap.name;
  const current = gateway.read("ConfigMap", name);
  assert.equal(current.immutable, true);
  const document = JSON.parse(current.data["openclaw.json"]);
  const entry = document.plugins.entries["oce-runtime-audit"];
  assert.equal(entry.hooks.allowConversationAccess, true);

  // The previous renderer enabled the audit plugin without adding conversation access.
  // Re-preparing the same revision must keep those bytes and the narrower access.
  delete entry.hooks;
  const prior = {
    ...current,
    data: { ...current.data, "openclaw.json": JSON.stringify(document) },
  };
  gateway.save(structuredClone(prior));
  await fixture.prepare();
  assert.deepEqual(gateway.read("ConfigMap", name).data, prior.data);

  for (const change of [
    (value) => {
      delete value.plugins.entries["oce-runtime-audit"];
    },
    (value) => {
      value.plugins.entries["oce-runtime-audit"].enabled = false;
    },
    (value) => {
      value.gateway.bind = "loopback";
    },
  ]) {
    const altered = structuredClone(document);
    change(altered);
    gateway.save({ ...prior, data: { ...prior.data, "openclaw.json": JSON.stringify(altered) } });
    await assert.rejects(
      fixture.prepare(),
      /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
    );
  }
});

test("a prepared revision's Gateway document refuses a changed Installation setting with a named conflict", async () => {
  // Issue 8494: the Gateway document embeds network.gatewayTrustedProxyCidrs. A pass of the
  // controller before that setting changed wrote the revision's immutable ConfigMap.
  const earlier = dedicatedFirstDeployFixture();
  await earlier.prepare();
  const name = earlier.gateway
    .read("Deployment", earlier.gatewayName)
    .spec.template.spec.volumes.find(({ name }) => name === "openclaw-configuration")
    .configMap.name;
  const written = earlier.gateway.read("ConfigMap", name);
  assert.deepEqual(JSON.parse(written.data["openclaw.json"]).gateway.trustedProxies, [
    "10.42.0.0/16",
  ]);

  // The controller restarts with another setting and prepares the same revision again.
  const fixture = dedicatedFirstDeployFixture({
    network: { gatewayTrustedProxyCidrs: ["10.42.0.0/16", "10.44.0.0/16"] },
  });
  fixture.gateway.save(structuredClone(written));
  await assert.rejects(fixture.prepare(), (error) => {
    // The fixed code lets the worker fail the deployment at once; the log keeps the name.
    assert.ok(error instanceof RevisionSnapshotConflict);
    assert.equal(error.code, "REVISION_SNAPSHOT_CONFLICT");
    // The Collector exports only the code, so it must differ from a foreign object's.
    assert.deepEqual(fixture.driver.describePrepareRevisionFailure(error), {
      code: "REVISION_SNAPSHOT_CONFLICT",
      stage: "gateway_config_map",
      errorClass: "RevisionSnapshotConflict",
      message: `Refusing invalid immutable Kubernetes ConfigMap ${name}: its data differs from this revision's current rendering.`,
    });
    return true;
  });
  assert.deepEqual(
    fixture.gateway.read("ConfigMap", name).data,
    written.data,
    "the immutable document is never rewritten",
  );
  // A new revision of the Agent renders into its own ConfigMap, so it can deploy.
  const next = dedicatedFirstDeployFixture({
    network: { gatewayTrustedProxyCidrs: ["10.42.0.0/16", "10.44.0.0/16"] },
    revision: { id: "revision-after-installation-change" },
  });
  next.gateway.save(structuredClone(written));
  await next.prepare();
  assert.deepEqual(next.gateway.read("ConfigMap", name).data, written.data);
  const nextName = next.gateway
    .read("Deployment", next.gatewayName)
    .spec.template.spec.volumes.find(({ name }) => name === "openclaw-configuration")
    .configMap.name;
  assert.notEqual(nextName, name);
  assert.deepEqual(
    JSON.parse(next.gateway.read("ConfigMap", nextName).data["openclaw.json"]).gateway
      .trustedProxies,
    ["10.42.0.0/16", "10.44.0.0/16"],
  );

  // An object that is not the Driver's immutable snapshot is no rendering conflict: it keeps
  // the plain ownership refusal, which the worker retries as before.
  fixture.gateway.save({ ...structuredClone(written), immutable: false });
  await assert.rejects(fixture.prepare(), (error) => {
    assert.ok(error instanceof OwnershipFailure);
    assert.ok(!(error instanceof RevisionSnapshotConflict));
    assert.equal(error.message, `Refusing invalid immutable Kubernetes ConfigMap ${name}.`);
    return true;
  });
});

test("dedicated Gateway waits for its own audit grant and reuses the winning Secret on retry", async (t) => {
  const target = gatewayAuditTarget((await harnessTlsFixture(t)).caBundle);
  const executionClusterCa = (await harnessTlsFixture(t)).caBundle;
  for (const statusCode of [409, 503]) {
    await t.test(`Secret create answers ${statusCode} after the Secret exists`, async () => {
      const registered = [];
      let grantsAvailable = false;
      const fixture = dedicatedFirstDeployFixture({
        splitCluster: true,
        executionClusterCa,
        gatewayRuntimeAuditTarget: target,
        gatewayRuntimeAudit: {
          async register(grant) {
            registered.push(grant);
            if (!grantsAvailable) {
              throw new DependencyUnavailableError("Runtime audit grant store is unavailable.");
            }
          },
          async remove() {},
        },
      });
      const { driver, gateway, gatewayName, gatewayNamespace, namespace, revision } = fixture;
      if (statusCode === 503) {
        revision.configuration = {
          ...revision.configuration,
          plugins: {
            entries: { "oce-runtime-audit": { hooks: { allowConversationAccess: false } } },
          },
        };
      }
      const name = gatewayAuditSecretName(revision);
      const create = gateway.clients.core.createNamespacedSecret;
      let creates = 0;
      gateway.clients.core.createNamespacedSecret = async (request) => {
        if (request.body.metadata.name !== name) {
          return await create(request);
        }
        creates += 1;
        if (statusCode === 409) {
          // A competing request stored different bytes first. Only its token can be accepted.
          request = structuredClone(request);
          request.body.stringData.token = Buffer.alloc(32, 123).toString("base64url");
        }
        await create(request);
        throw Object.assign(new Error("Create result was not acknowledged"), { statusCode });
      };

      await assert.rejects(fixture.prepare(), (error) => {
        const failure = driver.describePrepareRevisionFailure(error);
        assert.equal(failure.stage, "gateway_runtime_audit");
        assert.equal(failure.message, "Runtime audit grant store is unavailable.");
        return true;
      });
      assert.ok(!gateway.templates.some(({ name }) => name === gatewayName));
      const stored = gateway.read("Secret", name);
      const winningToken = Buffer.from(stored.data.token, "base64").toString("utf8");
      const grant = {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        agentRevisionId: revision.id,
        runtimeSource: "codex",
        tokenDigest: createHash("sha256").update(winningToken).digest("hex"),
      };
      assert.deepEqual(registered, [grant]);
      assert.equal(stored.metadata.namespace, gatewayNamespace);
      assert.equal(stored.immutable, true);
      assert.equal(stored.type, "Opaque");
      assert.deepEqual(Object.keys(stored.data), ["token"]);
      assert.equal(stored.metadata.labels["openclaw.dev/revision"], revision.id);
      assert.equal(
        stored.metadata.annotations["openclaw.dev/service-principal-id"],
        revision.servicePrincipalId,
      );
      assert.ok(!fixture.objects.has(fixture.key("Secret", name, namespace)));

      grantsAvailable = true;
      await fixture.prepare();
      assert.equal(creates, 1);
      assert.deepEqual(registered, [grant, grant]);
      assert.equal(gateway.read("Secret", name).metadata.uid, stored.metadata.uid);
      const gatewayDeployment = gateway.read("Deployment", gatewayName);
      const gatewayPod = gatewayDeployment.spec.template.spec;
      assert.equal(
        gatewayDeployment.spec.template.metadata.annotations[
          "openclaw.dev/runtime-audit-credential"
        ],
        stored.metadata.uid,
      );
      const harnessPod = fixture.read("Deployment", fixture.agentName).spec.template.spec;
      assert.equal(
        gatewayPod.volumes.find(({ name }) => name === "runtime-audit")?.secret.secretName,
        name,
      );
      assert.ok(!JSON.stringify(gatewayPod).includes(winningToken));
      assert.ok(!JSON.stringify(harnessPod).includes("runtime-audit"));
      const gatewayContainer = gatewayPod.containers[0];
      assert.deepEqual(
        gatewayContainer.volumeMounts.find(({ name }) => name === "runtime-audit"),
        { name: "runtime-audit", mountPath: "/var/run/openclaw-runtime-audit", readOnly: true },
      );
      assert.match(
        gatewayContainer.env.find(({ name }) => name === "NODE_EXTRA_CA_CERTS")?.value,
        /^\/etc\/openclaw(?:-managed)?\/execution-ca\.pem$/,
      );
      assert.deepEqual(
        gatewayContainer.volumeMounts.find(({ name }) => name === "runtime-audit-ca"),
        { name: "runtime-audit-ca", mountPath: "/etc/openclaw-runtime-audit", readOnly: true },
      );
      const destination = gateway.read("ConfigMap", `${name}-ca`);
      assert.equal(destination.immutable, true);
      assert.equal(destination.data["ca.pem"], target.caBundle);
      assert.deepEqual(JSON.parse(destination.data["destination.json"]), {
        url: target.endpoint,
        source: grant.runtimeSource,
        revisionId: revision.id,
      });
      assert.equal(destination.data["openclaw.json"], undefined);
      // The audit plugin is folded into the single immutable revision ConfigMap.
      const configVolume = "openclaw-configuration";
      assert.equal(
        gatewayContainer.volumeMounts.find(({ name }) => name === configVolume).readOnly,
        true,
      );
      const configMapVolume = gatewayPod.volumes.find(({ name }) => name === configVolume);
      assert.equal(configMapVolume?.projected, undefined);
      assert.ok(configMapVolume?.configMap?.name);
      assert.equal(
        configMapVolume.configMap.items.find(({ key }) => key === "openclaw.json")?.path,
        "openclaw.json",
      );
      const plugin = "oce-runtime-audit";
      const { plugins } = JSON.parse(
        gateway.read("ConfigMap", configMapVolume.configMap.name).data["openclaw.json"],
      );
      assert.equal(plugins.entries[plugin].enabled, true);
      assert.equal(plugins.entries[plugin].hooks.allowConversationAccess, statusCode !== 503);
      assert.ok(plugins.load.paths.includes(`/app/oce-plugins/${plugin}`));
      assert.deepEqual(gateway.read("NetworkPolicy", `allow-${name}`).spec, {
        podSelector: {
          matchLabels: {
            "openclaw.dev/workload-role": "gateway",
            "openclaw.dev/namespace": revision.namespaceId,
            "openclaw.dev/agent": revision.agentId,
            "openclaw.dev/revision": revision.id,
            [NETWORK_PROFILE_LABEL]: ORDINARY_NETWORK_PROFILE,
          },
        },
        policyTypes: ["Egress"],
        egress: [
          {
            to: [
              {
                namespaceSelector: {
                  matchLabels: { "kubernetes.io/metadata.name": target.peer.namespace },
                },
                podSelector: { matchLabels: target.peer.podLabels },
              },
            ],
            ports: [{ protocol: "TCP", port: "runtime-audit" }],
          },
        ],
      });
      assert.ok(!fixture.objects.has(fixture.key("NetworkPolicy", `allow-${name}`, namespace)));

      fixture.markWorkloadsReady();
      fixture.state.connected = true;
      assert.equal((await fixture.prepare()).ready, true);
      const beforeActivation = registered.length;
      await driver.activateRevision(revision, authContext(revision));
      assert.deepEqual(registered.slice(beforeActivation), [grant]);
      assert.equal(creates, 1);
    });
  }
});

test("staged Codex account and PAT authentication use fixed routing while static OpenAI retains provider settings", () => {
  const driver = new KubernetesComputeDriver(routedOptions());
  const harness = { id: "codex", version: "1.0.0", mode: "dedicated", overrides: {} };
  const accountAuth = {
    method: "credential_source",
    sourceId: "cs_codex_account",
  };
  const staticAuth = { ...accountAuth, sourceId: "cs_static" };
  const configuration = { agents: { defaults: { model: "codex/model-fixture" } } };
  const withProvider = {
    ...harness,
    overrides: {
      modelProvider: {
        protocol: "openai-responses",
        baseUrl: "https://other.example.test/v1",
      },
    },
  };
  for (const [auth, preset] of [
    [accountAuth, "builtin_codex"],
    [staticAuth, "codex-pat"],
  ]) {
    assert.deepEqual(driver.resolveHarnessConfiguration(harness, auth, configuration, preset), {});
    assert.throws(
      () => driver.resolveHarnessConfiguration(withProvider, auth, configuration, preset),
      /explicit modelProvider override requires/,
    );
  }
  const openAi = driver.resolveHarnessConfiguration(
    withProvider,
    staticAuth,
    configuration,
    "openai",
  );
  assert.equal(openAi.modelProvider.protocol, "openai-responses");
  assert.equal(openAi.modelProvider.baseUrl, "https://other.example.test/v1");
});

async function verifyNativeCodexStartup(t, { sourceType, loginMode, providerPat }) {
  // The admission snapshot has a Source type and TokenService owner, but no duplicated loginMode.
  // Controlled Sandbox/Proxy transports capture Compute's launch; no native deployment is claimed.
  const auth = {
    method: "credential_source",
    sourceId: "cs_codex_account",
  };
  const preset = resolveModelCredentialPreset({
    presetId: providerPat ? "codex-pat" : "builtin_codex",
    configuration: { agents: { defaults: { model: "codex/gpt-5" } } },
    harness: { id: "codex", version: "1.0.0", mode: "dedicated", overrides: {}, configuration: {} },
  });
  assert.ok(preset);
  const accountDestinations = [
    "POST chatgpt.com:443/backend-api/codex/responses",
    "GET chatgpt.com:443/backend-api/wham/accounts/check",
    "GET chatgpt.com:443/backend-api/wham/config/bundle",
  ];
  const expectedDestinations = providerPat
    ? [
        "GET auth.openai.com:443/api/accounts/v1/user-auth-credential/whoami",
        "GET chatgpt.com:443/backend-api/codex/models",
        ...accountDestinations,
        "GET chatgpt.com:443/backend-api/wham/settings/user",
        "GET chatgpt.com:443/backend-api/wham/usage",
      ]
    : accountDestinations;
  assert.deepEqual(
    preset.destinations
      .map(({ method, host, port, path }) => `${method} ${host}:${port}${path}`)
      .toSorted(),
    expectedDestinations.toSorted(),
  );
  const binary = OPEN_SHELL_CODEX_BINARIES[0];
  const grants = [...new Set(preset.destinations.map(({ host }) => host))].map((host, index) => ({
    id: `codex-model-${index}`,
    binary,
    host,
    ports: [{ from: 443, to: 443 }],
  }));
  const requests = preset.destinations.map(({ method, path, host, port }) => ({
    binary,
    host,
    ports: [{ from: port, to: port }],
    requestPolicy: { type: "http", method, path },
  }));
  const binding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: auth.sourceId },
    consumer: { kind: "model", providerId: "codex" },
    projection: { environment: "CODEX_ACCESS_TOKEN" },
    injectionPolicy: {
      allowedRequests: requests.map((request) => ({
        ...request,
        presentation: { header: "authorization" },
      })),
    },
  };
  const captured = new Error("captured staged Codex launch");
  let requirements;
  const sandbox = {
    ...nativeSandboxIdentity(),
    supportsHarnessExecutionMode: { codex: { dedicated: { supported: true } } },
    async provisionHarness() {
      assert.fail("staged credentials require the idle Sandbox path");
    },
    async provisionStagedHarness(context) {
      requirements = context.requirements;
      throw captured;
    },
    async prepareStagedHarness() {},
    async activateStagedHarness() {},
    async observeNetworkPolicy() {
      return { state: "applied", matches: true };
    },
    async harnessStatus() {
      return { state: "starting" };
    },
  };
  const proxy = {
    id: sandbox.id,
    implementation: sandbox.implementation,
    capability: "credential_proxy",
    async retireSource() {},
    async deployProxy() {
      return {};
    },
    async configureDeployment() {
      assert.fail("Worker configures the credential binding");
    },
    async getDeploymentStatus() {
      return { state: "ready" };
    },
    async removeDeployment() {},
  };
  const owner = {
    ref: {
      id: sandbox.id,
      implementation: sandbox.implementation,
      configurationId: "a".repeat(64),
    },
    require(capability) {
      return capability === "sandbox" ? sandbox : proxy;
    },
  };
  const fixture = dedicatedFirstDeployFixture({
    sandboxDriver: sandbox,
    credentialDeliveryRegistration: owner,
    context: {
      harnessAuth: auth,
      async configureCredentialDeployment() {
        assert.fail("launch captured before binding configuration");
      },
    },
    revision: {
      sandboxDriverId: sandbox.id,
      plugins: undefined,
      harness: {
        id: "codex",
        version: "1.0.0",
        mode: "dedicated",
        overrides: {},
        configuration: {},
      },
      harnessAuth: auth,
      credentialSources: [
        {
          sourceId: auth.sourceId,
          sourceType,
          tokenServiceInstanceId: "tokens",
        },
      ],
      sandboxPolicy: {
        driverId: sandbox.id,
        implementation: sandbox.implementation,
        version: 1,
        defaults: {},
        additions: grants,
      },
      credentialDeployment: {
        proxyDriverId: proxy.id,
        driver: owner.ref,
        networkAccessPolicy: {
          allowed: grants.map(({ binary, host, ports }) => ({ binary, host, ports })),
        },
        bindings: [binding],
      },
    },
  });
  assert.equal((await fixture.prepare()).ready, false);
  fixture.markReady(fixture.gatewayName);
  await assert.rejects(fixture.prepare(), (error) => error === captured);
  assert.equal(requirements.loginMode, loginMode);
  assert.equal(
    requirements.environment.some(
      ({ name, value }) => name === "OCE_CODEX_CREDENTIAL_SOURCE" && value === "1",
    ),
    providerPat,
  );
  const { codex } = inspectOpenShellCodexCommand(t, requirements.command, { compact: true });
  const runtime = createCodexStartup(t, {
    loginMode,
    providerPat,
    native: [
      ...(providerPat ? [login()] : []),
      probe([
        { type: "turn.started" },
        { type: "item.completed", item: { type: "agent_message", text: "READY" } },
        { type: "turn.completed" },
      ]),
    ],
  });
  runtime.start(codex);
  runtime.assertNativeScriptConsumed();
  assert.equal(runtime.appServerStarts, 1);
  for (const { args } of [...runtime.probeSpawns, ...runtime.appServerSpawns]) {
    const overrides = args.filter((_, index) => args[index - 1] === "-c");
    if (!providerPat) {
      assert.ok(overrides.includes('model_provider="oce-openai-https"'));
      assert.ok(overrides.includes("model_providers.oce-openai-https.requires_openai_auth=true"));
      assert.ok(overrides.includes("model_providers.oce-openai-https.supports_websockets=false"));
    }
    assert.equal(
      overrides.some((value) => value.includes(".base_url=")),
      false,
    );
  }
  const authFile = JSON.parse(
    await readFile(join(runtime.appServerSpawns[0].env.CODEX_HOME, "auth.json"), "utf8"),
  );
  if (providerPat) {
    assert.deepEqual(Object.keys(authFile), ["personal_access_token"]);
    assert.match(authFile.personal_access_token, /^openshell:resolve:env:/);
    assert.equal(runtime.appServerSpawns[0].env.CODEX_ACCESS_TOKEN, undefined);
  } else {
    assert.equal(authFile.auth_mode, "chatgptAuthTokens");
    assert.equal(authFile.tokens.account_id, "account-fixture");
    assert.match(authFile.tokens.access_token, /^openshell:resolve:env:/);
  }
}

for (const { name, ...auth } of [
  {
    name: "OAuth",
    sourceType: "oauth2-refresh-token",
    loginMode: "chatgptAuthTokens",
    providerPat: false,
  },
  { name: "PAT", sourceType: "static", loginMode: "codex_pat", providerPat: true },
]) {
  test(`Compute selects native ${name} startup for an admitted Codex model`, (t) =>
    verifyNativeCodexStartup(t, auth));
}

test("saved OAuth model providers use API-key startup on both dedicated Harnesses", async () => {
  const modelProviderId = "mpr_00000000-0000-4000-8000-000000000001";
  for (const id of ["codex", "openclaw"]) {
    let launch;
    const sandboxDriver = managedSandbox((requirements) => {
      launch = requirements;
    });
    const staged = stagedManagedRelease(sandboxDriver, { harnessId: id });
    const account = {
      ...staged.revision.credentialSources[0],
      sourceType: "oauth2-refresh-token",
      connectionTemplate: { id: "ctp_00000000-0000-4000-8000-000000000002", version: 1 },
    };
    const fixture = dedicatedFirstDeployFixture({
      ...staged,
      sandboxDriver,
      revision: {
        ...staged.revision,
        plugins: undefined,
        sandboxDriverId: sandboxDriver.id,
        harness: { id, version: "1.0.0", mode: "dedicated", modelProviderId },
        configuration: createHarnessConfiguration(id, "gpt-5"),
        credentialSources: [account],
      },
    });
    await fixture.prepare();
    fixture.markReady(fixture.gatewayName);
    await fixture.prepare();
    assert.equal(launch.loginMode, "api_key");

    // A template-backed Source must not acquire the built-in account login.
    const mismatch = structuredClone(fixture.revision);
    mismatch.credentialDeployment.bindings[0].projection.environment = "CODEX_ACCESS_TOKEN";
    assert.throws(
      () =>
        fixture.driver.validateExecutionAdmission(mismatch, staged.credentialDeliveryRegistration),
      /model credential does not match Codex account login/,
    );
  }
});

test("staged Repository Compute freezes and revalidates dedicated Harness runtime inputs", async (t) => {
  // A revision deployed before pull request creation moved to every process keeps gh.
  for (const [harnessId, publicationAllowed, direct = false, retainedGh = false] of [
    ["codex", false],
    ["codex", true, false, true],
    ["openclaw", true],
    ["openclaw", true, true],
  ]) {
    await t.test(
      `${harnessId} ${publicationAllowed ? "write" : "read"}${direct ? " direct" : ""}`,
      async (t) => {
        const base = buildSandboxInstallation().drivers.sandbox.configuration;
        const sandbox = new ManagedOpenShellSandbox(base, {
          id: "openshell-sandbox",
          backend: backendFor({
            async getSandbox() {
              return undefined;
            },
          }),
        });
        const captured = new Error("captured fresh staged Harness requirements");
        let requirements;
        t.mock.method(sandbox, "provisionStagedHarness", async (context) => {
          requirements = context.requirements;
          throw captured;
        });
        const proxy = {
          id: sandbox.id,
          implementation: sandbox.implementation,
          capability: "credential_proxy",
          async retireSource() {},
          async deployProxy() {
            return {};
          },
          async configureDeployment() {},
          async getDeploymentStatus() {
            return { state: "ready" };
          },
          async removeDeployment() {},
        };
        const registration = {
          ref: {
            id: sandbox.id,
            implementation: sandbox.implementation,
            configurationId: "a".repeat(64),
          },
          require(capability) {
            return capability === "sandbox" ? sandbox : proxy;
          },
        };
        const auth = {
          method: "credential_source",
          sourceId: "cs_model",
        };
        const model = {
          bindingRef: "model",
          sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: auth.sourceId },
          consumer: { kind: "model", providerId: harnessId === "codex" ? "codex" : "openai" },
          projection: {
            environment: harnessId === "codex" ? "CODEX_ACCESS_TOKEN" : "OPENAI_API_KEY",
          },
        };
        const repository = {
          bindingRef: "repository",
          sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: "cs_git" },
          consumer: { kind: "repository" },
          projection: { environment: "GITHUB_TOKEN" },
        };
        const reports = {
          bindingRef: "reports",
          sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: "cs_reports" },
          consumer: { kind: "credential_source" },
          projection: { environment: "REPORTS_TOKEN" },
        };
        const injection = (requests) => ({
          allowedRequests: requests.map((request) => ({
            ...request,
            presentation: { header: "authorization" },
          })),
        });
        const reportsRequest = {
          binary: "/usr/bin/curl",
          host: "reports.example.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "GET", path: "/v1/reports" },
        };
        const modelRequest = {
          binary: harnessId === "codex" ? OPEN_SHELL_CODEX_BINARIES[0] : "/usr/local/bin/node",
          host: harnessId === "codex" ? "chatgpt.com" : "api.openai.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: {
            type: "http",
            method: "POST",
            path: harnessId === "codex" ? "/backend-api/codex/responses" : "/v1/responses",
          },
        };
        const grants = [
          { repository: "octo/project", access: publicationAllowed ? "write" : "read" },
          { repository: "octo/second", access: "read" },
        ];
        const repositoryRequests = [
          ...openShellRepositoryCredentialRequests(grants),
          ...(publicationAllowed
            ? [
                {
                  ...githubPullRequestCreationRequest("octo/project"),
                  ...(retainedGh && { binary: "/usr/local/bin/gh" }),
                },
              ]
            : []),
        ];
        const configuration = createHarnessConfiguration(harnessId, "gpt-5");
        // A caller can also list a home directory. OpenShell must leave its contents alone.
        const customSkill = "/home/node/.oce/skills/github-repository-rest";
        const makeFixture = () =>
          dedicatedFirstDeployFixture({
            images: { ...fixtureRelease, requireImmutableDigest: true },
            servicePrincipalCredentials: { mode: "disabled" },
            network: {
              providerHarness: {
                namespace: "openshell-system",
                podLabels: { app: "openshell-gateway" },
                address: "10.43.0.50",
                port: 8080,
              },
            },
            sandboxDriver: sandbox,
            credentialDeliveryRegistration: registration,
            context: { harnessAuth: auth, async configureCredentialDeployment() {} },
            revision: {
              ...nativeSandboxRevision(sandbox.id),
              harness: {
                id: harnessId,
                version: "1.0.0",
                mode: "dedicated",
                overrides: {},
                // OAuth uses fixed Codex account routing rather than the Installation endpoint.
                ...(harnessId === "codex" && { configuration: {} }),
              },
              configuration: {
                ...configuration,
                agents: {
                  ...configuration.agents,
                  defaults: { ...configuration.agents.defaults, skills: ["github", "slack"] },
                },
                skills: {
                  ...(publicationAllowed && { load: { extraDirs: [customSkill] } }),
                  entries: { github: { enabled: true } },
                },
              },
              harnessAuth: auth,
              credentialSources: [
                {
                  sourceId: auth.sourceId,
                  sourceType: harnessId === "codex" ? "oauth2-refresh-token" : "static",
                  tokenServiceInstanceId: "tokens",
                },
                {
                  sourceId: repository.sourceRef.id,
                  sourceType: "github-app-installation",
                  tokenServiceInstanceId: "tokens",
                },
                ...(direct
                  ? [
                      {
                        sourceId: "cs_reports",
                        sourceType: "static",
                        tokenServiceInstanceId: "tokens",
                      },
                    ]
                  : []),
              ],
              repositoryCredentials: {
                authorization: "credential_source",
                driver: { id: "repository", implementation: "github" },
                bindings: grants.map(({ repository }, index) => ({
                  repositoryRef: repository.split("/")[1],
                  profile: "github-repository",
                  backendId: "github-primary",
                  grant: {
                    providerInstanceId: "github",
                    repositoryId: String(42 + index),
                    grantId: repository,
                  },
                })),
              },
              sandboxPolicy: {
                driverId: sandbox.id,
                implementation: sandbox.implementation,
                version: 1,
                defaults: {},
                additions: [],
                repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants),
              },
              credentialDeployment: {
                proxyDriverId: proxy.id,
                driver: registration.ref,
                bindings: [
                  { ...model, injectionPolicy: injection([modelRequest]) },
                  { ...repository, injectionPolicy: injection(repositoryRequests) },
                  ...(direct ? [{ ...reports, injectionPolicy: injection([reportsRequest]) }] : []),
                ],
                networkAccessPolicy: {
                  allowed: [
                    modelRequest,
                    ...repositoryRequests,
                    ...(direct ? [reportsRequest] : []),
                  ],
                },
              },
            },
          });
        // Both dedicated Harnesses can use the configured images without build-time approval.
        const fixture = makeFixture();
        const browserEnabled = harnessId === "codex";
        if (browserEnabled) {
          fixture.revision.configuration = {
            ...fixture.revision.configuration,
            gateway: {
              ...fixture.revision.configuration.gateway,
              controlUi: { enabled: true, allowedOrigins: ["https://agent.example.test"] },
              auth: {
                mode: "trusted-proxy",
                trustedProxy: {
                  userHeader: "x-occ-identity",
                  requiredHeaders: ["x-openclaw-scopes"],
                  allowUsers: ["occ-workspace-files"],
                },
                identityScopes: { "occ-workspace-files": ["operator.admin"] },
              },
            },
          };
        }
        if (!publicationAllowed) {
          for (const [skills, message] of [
            [{ entries: [] }, "Configuration setting skills.entries must be an object."],
            [
              { entries: { github: [] } },
              "Configuration setting skills.entries.github must be an object.",
            ],
            [
              { entries: { "github-repository-rest": [] } },
              "Configuration setting skills.entries.github-repository-rest must be an object.",
            ],
          ]) {
            assert.throws(
              () =>
                fixture.driver.admitRevision({
                  ...fixture.revision,
                  configuration: { ...fixture.revision.configuration, skills },
                }),
              (error) => {
                assert.ok(error instanceof ConfigurationHarnessError);
                assert.ok(error instanceof RevisionGatewayConfigurationError);
                assert.equal(error.code, "INVALID_GATEWAY_CONFIGURATION");
                assert.equal(error.message, message);
                assert.deepEqual(fixture.driver.describePrepareRevisionFailure(error), {
                  code: "INVALID_GATEWAY_CONFIGURATION",
                  stage: "prepare_revision",
                  errorClass: "RevisionGatewayConfigurationError",
                  message,
                });
                return true;
              },
            );
          }
        }
        if (direct) {
          const {
            repositoryCredentials: _omitRepo,
            sandboxPolicy: _omitPolicy,
            ...withoutRepository
          } = fixture.revision;
          const directOnlyRevision = {
            ...withoutRepository,
            credentialDeployment: {
              ...fixture.revision.credentialDeployment,
              bindings: fixture.revision.credentialDeployment.bindings.filter(
                ({ bindingRef }) => bindingRef !== "repository",
              ),
            },
          };
          assert.throws(
            () =>
              fixture.driver.admitRevision({
                ...directOnlyRevision,
                configuration: {
                  ...directOnlyRevision.configuration,
                  skills: { load: { extraDirs: "/operator/skills" } },
                },
              }),
            (error) => {
              assert.ok(error instanceof ConfigurationHarnessError);
              assert.ok(error instanceof RevisionGatewayConfigurationError);
              assert.equal(error.code, "INVALID_GATEWAY_CONFIGURATION");
              assert.equal(
                error.message,
                "Configuration setting skills.load.extraDirs must be an array of strings.",
              );
              return true;
            },
          );
        }
        fixture.revision.compute.admission = fixture.driver.admitRevision(fixture.revision);
        fixture.revision.compute.runtimeInputs = fixture.driver.snapshotRuntimeInputs(
          fixture.revision,
        );
        const frozen = decodeReplacementRuntime(fixture.revision.compute.runtimeInputs);
        assert.equal(frozen.scope, "repository-policy");
        assert.equal(frozen.workspace.mode, "service");
        assert.match(frozen.workspace.url, /\/node$/);
        fixture.driver.validateRepositoryCredentials(fixture.revision.harness, sandbox.id);
        // Revision activation must recheck the frozen route before it provisions the Sandbox.
        const originalInputs = fixture.revision.compute.runtimeInputs;
        fixture.revision.compute.runtimeInputs = encodeReplacementRuntime({
          ...frozen,
          workspace: { ...frozen.workspace, url: frozen.workspace.url + "/other" },
        });
        await assert.rejects(
          fixture.prepare(),
          /admitted repository runtime images or policy no longer match/,
        );
        fixture.revision.compute.runtimeInputs = originalInputs;
        assert.equal((await fixture.prepare()).ready, false);
        const pod = fixture.read("Deployment", fixture.gatewayName).spec.template.spec;
        const [gateway] = pod.containers;
        const config = pod.volumes.find(({ name }) => name === "openclaw-configuration");
        const baseConfig = JSON.parse(
          fixture.read("ConfigMap", config.configMap.name).data["openclaw.json"],
        );
        const prepare = pod.initContainers.find(({ name }) => name === "prepare-private-state");
        assert.doesNotMatch(prepare.args[0], /\.oce\/skills/u);
        // The Gateway replaces generic GitHub instructions only with a skill the Agent can use.
        assert.equal(baseConfig.skills.entries.github.enabled, false);
        assert.equal(baseConfig.skills.allowBundled, undefined);
        // Only a Dedicated OpenClaw direct binding adds the direct credential reader skill.
        if (publicationAllowed) {
          assert.deepEqual(baseConfig.agents.defaults.skills, [
            "github-repository-rest",
            "slack",
            ...(direct ? ["direct-credentials"] : []),
          ]);
          assert.deepEqual(baseConfig.skills.load.extraDirs, [
            customSkill,
            "/usr/local/lib/oce/skills/github-repository-rest",
            ...(direct ? ["/usr/local/lib/oce/skills/direct-credentials"] : []),
          ]);
        } else {
          assert.equal(baseConfig.skills.entries["github-repository-rest"]?.enabled, false);
          assert.doesNotMatch(
            JSON.stringify(baseConfig.skills.load ?? {}),
            /github-repository-rest/,
          );
        }
        if (browserEnabled) {
          assert.equal(
            gateway.volumeMounts.find(({ name }) => name === config.name)?.readOnly,
            true,
          );
          assert.equal(
            gateway.volumeMounts.find(({ name }) => name === config.name)?.mountPath,
            "/etc/openclaw",
          );
          // Staged preparation publishes no browser rules, so no transport resolves before
          // activation.
          await assert.rejects(
            fixture.driver.getGatewayBrowserRequest(
              fixture.revision,
              { installationId: "installation-a", principalId: "principal-a", mode: "chat" },
              AbortSignal.timeout(1000),
            ),
            { name: "DependencyUnavailableError" },
          );
          assert.equal(
            baseConfig.gateway.auth.trustedProxy.delegation.credentialFile,
            "/var/run/openclaw/browser-delegation/browser-key",
          );

          // Run the generated launcher with the Pod config and revision identity. This
          // fixture has no status server or mounted image assets.
          const [, ...programPieces] = gateway.args;
          const pluginVolume = pod.volumes.find(({ name }) => name === "openclaw-plugin-runtime");
          const pluginConfig = fixture.read("ConfigMap", pluginVolume.configMap.name);
          const manifest = gateway.env.find(
            ({ name }) => name === "OPENCLAW_PLUGIN_RUNTIME_MANIFEST",
          );
          const launched = await runOpenClawRuntimeHelper(undefined, [], {
            baseConfig,
            files: [[manifest.value, pluginConfig.data["runtime.json"]]],
            env: Object.fromEntries(
              gateway.env
                .filter(
                  ({ name, value }) =>
                    name !== "OPENCLAW_RUNTIME_STATUS_PORT" &&
                    name !== "OPENCLAW_WORKSPACE_DIR" &&
                    value !== undefined,
                )
                .map(({ name, value }) => [name, value]),
            ),
            gatewayEntrypoint: inflateRawSync(
              Buffer.from(programPieces.join(""), "base64"),
            ).toString("utf8"),
            setTimeout: () => ({ unref() {} }),
          });
          const spawned = launched.calls.find(({ args }) => args?.[1] === "gateway");
          assert.equal(spawned?.options?.env?.OPENCLAW_CONFIG_READONLY, "1");
        }
        fixture.markReady(fixture.gatewayName);
        // Capture the real Compute-to-Sandbox request before any native runtime is launched.
        await assert.rejects(fixture.prepare(), (error) => error === captured);
        assert.equal(
          requirements.image,
          harnessId === "openclaw" ? fixtureRelease.gateway : fixtureRelease.agent,
        );
        assert.equal(
          requirements.environment.find(({ name }) => name === "OCE_INSPECTED_WORKSPACE_NODE_URL")
            ?.value,
          frozen.workspace.url,
        );
        // No worker holds this delivery: a controller-only upgrade may retain the revision.
        const disposition = (revision, signal = AbortSignal.timeout(2_000)) =>
          fixture.driver.repositoryWorkerRestartDisposition(revision, signal);
        assert.equal(await disposition(fixture.revision), "not-applicable");
        assert.equal(await disposition(fixture.revision, AbortSignal.abort()), "unknown");
        const { driver, bindings } = fixture.revision.repositoryCredentials;
        assert.equal(
          await disposition({
            ...fixture.revision,
            repositoryCredentials: { driver, bindings, deadlineWallMs: 1 },
          }),
          "unknown",
          "a session-backed revision has no OpenShell owner here",
        );
        assert.equal(
          await disposition({
            ...fixture.revision,
            credentialDeployment: {
              ...fixture.revision.credentialDeployment,
              driver: { ...registration.ref, configurationId: "b".repeat(64) },
            },
          }),
          "unknown",
          "another credential delivery registration is not this owner",
        );
        assert.equal(
          await disposition({
            ...fixture.revision,
            credentialDeployment: {
              ...fixture.revision.credentialDeployment,
              proxyDriverId: "other",
            },
          }),
          "unknown",
          "another Credential Proxy is not this owner",
        );
        const implementation = Object.getOwnPropertyDescriptor(sandbox, "implementation");
        Object.defineProperty(sandbox, "implementation", { value: "strands-box" });
        assert.equal(await disposition(fixture.revision), "unknown", "only OpenShell is assessed");
        Object.defineProperty(sandbox, "implementation", implementation);
        const [key, namespace] = [...fixture.objects].find(
          ([, value]) => value.kind === "Namespace",
        );
        fixture.objects.delete(key);
        assert.equal(await disposition(fixture.revision), "unknown", "the Namespace must be owned");
        fixture.objects.set(key, namespace);
        assert.equal(await disposition(fixture.revision), "not-applicable");
      },
    );
  }
});

test("dedicated Gateway refuses a revision audit Secret owned by another revision", async (t) => {
  const recorded = [];
  const fixture = dedicatedFirstDeployFixture({
    gatewayRuntimeAuditTarget: gatewayAuditTarget((await harnessTlsFixture(t)).caBundle),
    gatewayRuntimeAudit: {
      async register(grant) {
        recorded.push(grant);
      },
      async remove() {},
    },
  });
  const { gateway, gatewayName, revision } = fixture;
  const name = gatewayAuditSecretName(revision);
  gateway.save({
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name,
      namespace: fixture.gatewayNamespace,
      uid: "foreign-audit-secret",
      labels: { "openclaw.dev/revision": "different-revision" },
    },
    type: "Opaque",
    immutable: true,
    data: { token: Buffer.from(Buffer.alloc(32, 123).toString("base64url")).toString("base64") },
  });
  const foreign = gateway.read("Secret", name);
  await assert.rejects(fixture.prepare(), (error) => {
    assert.equal(
      fixture.driver.describePrepareRevisionFailure(error).code,
      "KUBERNETES_OWNERSHIP_CONFLICT",
    );
    return true;
  });
  assert.deepEqual(gateway.read("Secret", name), foreign);
  assert.deepEqual(recorded, []);
  assert.ok(!gateway.templates.some(({ name }) => name === gatewayName));
});

test("dedicated Gateway suspends the audit grant on stop and retires the owned Secret", async (t) => {
  const registered = [];
  const removed = [];
  let activeGrant;
  let observedDrained = false;
  const fixture = dedicatedFirstDeployFixture({
    gatewayRuntimeAuditTarget: gatewayAuditTarget((await harnessTlsFixture(t)).caBundle),
    gatewayRuntimeAudit: {
      async register(grant) {
        registered.push(grant);
        activeGrant = grant;
      },
      async remove(scope) {
        assert.ok(observedDrained, "The Gateway must finish before its grant is withdrawn");
        // Revocation names the revision, not a token: a stale grant goes too.
        assert.deepEqual(scope, {
          namespaceId: fixture.revision.namespaceId,
          agentId: fixture.revision.agentId,
          agentRevisionId: fixture.revision.id,
          runtimeSource: "codex",
        });
        if (activeGrant !== undefined) {
          removed.push(activeGrant);
          activeGrant = undefined;
        }
      },
      async exists(scope) {
        assert.ok(observedDrained, "The Gateway must finish before checking for an orphan grant");
        assert.deepEqual(scope, {
          namespaceId: fixture.revision.namespaceId,
          agentId: fixture.revision.agentId,
          agentRevisionId: fixture.revision.id,
          runtimeSource: "codex",
        });
        return activeGrant !== undefined;
      },
    },
  });
  const { driver, revision, clients, objects, key, read, save, gatewayName, agentName } = fixture;
  const name = gatewayAuditSecretName(revision);

  // Model Kubernetes deletion and observe when the exact Gateway Pods are gone.
  const deleteResource =
    (kind) =>
    async ({ name, namespace, body }) => {
      const resource = read(kind, name, namespace);
      assert.equal(body.preconditions.uid, resource.metadata.uid);
      objects.delete(key(kind, name, namespace));
    };
  for (const kind of ["ConfigMap", "Secret", "Service", "ServiceAccount"]) {
    clients.core[`deleteNamespaced${kind}`] = deleteResource(kind);
  }
  clients.apps.deleteNamespacedDeployment = deleteResource("Deployment");
  clients.networking.deleteNamespacedNetworkPolicy = deleteResource("NetworkPolicy");
  clients.objects.patch = async (resource) => {
    resource.metadata.uid ??= `${resource.metadata.name}-uid`;
    resource.metadata.resourceVersion ??= "1";
    save(resource);
    return resource;
  };
  clients.objects.delete = async (...args) => {
    const [{ kind, metadata }, , , , , , body] = args;
    return deleteResource(kind)({ ...metadata, body });
  };
  const listPods = clients.core.listNamespacedPod;
  clients.core.listNamespacedPod = async (request) => {
    const labels = labelSelectorLabels(request.labelSelector);
    const gateway = labels["openclaw.dev/workload-role"] === "gateway";
    if (objects.has(key("Deployment", gateway ? gatewayName : agentName))) {
      return await listPods(request);
    }
    if (gateway) {
      assert.equal(labels["openclaw.dev/revision"], revision.id);
      observedDrained = true;
    }
    return { items: [] };
  };

  await fixture.prepare();
  const uid = read("Secret", name).metadata.uid;
  const grant = registered[0];
  await driver.stopRevision(revision);
  assert.deepEqual(removed, [grant]);
  assert.equal(read("Secret", name).metadata.uid, uid);
  assert.ok(!objects.has(key("NetworkPolicy", `allow-${name}`)));
  assert.ok(!objects.has(key("ConfigMap", `${name}-ca`)));
  observedDrained = false;

  await fixture.prepare();
  assert.deepEqual(registered, [grant, grant]);
  assert.equal(read("Secret", name).metadata.uid, uid);
  assert.ok(objects.has(key("NetworkPolicy", `allow-${name}`)));
  // The controller owns the Secret. When it is lost out of band, Stop still revokes the
  // revision's grant, and the next start issues a fresh credential in a new Secret.
  objects.delete(key("Secret", name));
  await driver.stopRevision(revision);
  assert.deepEqual(removed, [grant, grant]);
  assert.equal(activeGrant, undefined);
  observedDrained = false;
  await fixture.prepare();
  const reissued = registered.at(-1);
  assert.equal(registered.length, 3);
  assert.notEqual(reissued.tokenDigest, grant.tokenDigest);
  // A grant whose token no longer matches the Secret is revoked on retirement too.
  activeGrant = grant;
  await driver.retireRevision(revision);
  assert.deepEqual(removed, [grant, grant, grant]);
  assert.ok(!objects.has(key("Secret", name)));
  assert.ok(!objects.has(key("NetworkPolicy", `allow-${name}`)));
  assert.ok(!objects.has(key("ConfigMap", `${name}-ca`)));
});

test("stopping a dedicated Gateway revokes its audit grant after Namespace loss", async (t) => {
  let activeScope;
  const fixture = dedicatedFirstDeployFixture({
    gatewayRuntimeAuditTarget: gatewayAuditTarget((await harnessTlsFixture(t)).caBundle),
    gatewayRuntimeAudit: {
      async register({ tokenDigest, ...scope }) {
        assert.ok(tokenDigest);
        activeScope = scope;
      },
      async remove(scope) {
        assert.deepEqual(scope, activeScope);
        activeScope = undefined;
      },
      async exists() {
        return activeScope !== undefined;
      },
    },
  });
  const { clients, driver, objects, revision } = fixture;
  await fixture.prepare();
  assert.deepEqual(activeScope, {
    namespaceId: revision.namespaceId,
    agentId: revision.agentId,
    agentRevisionId: revision.id,
    runtimeSource: "codex",
  });

  // Kubernetes loses the Namespace and its Pods. The audit grant lives in the controller.
  objects.clear();
  clients.core.listNamespacedPod = async () => ({ items: [] });
  await driver.stopRevision(revision);
  assert.equal(activeScope, undefined);
});

test("replacing an embedded Gateway revokes the predecessor runtime audit grant and removes its audit artifacts", async (t) => {
  const registered = [];
  const removed = [];
  const activeGrants = new Set(["rev_embedded_audit_old"]);
  const target = gatewayAuditTarget((await harnessTlsFixture(t)).caBundle);
  const driver = new KubernetesComputeDriver(
    routedOptions({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
      },
      servicePrincipalCredentials: {
        mode: "projectedServiceAccountToken",
        audience: "openclaw-controller",
        expirationSeconds: 900,
      },
    }),
    {
      gatewayRuntimeAuditTarget: target,
      gatewayRuntimeAudit: {
        async register(grant) {
          registered.push(grant);
          activeGrants.add(grant.agentRevisionId);
        },
        async remove(scope) {
          removed.push(scope);
          activeGrants.delete(scope.agentRevisionId);
        },
        async exists(scope) {
          return activeGrants.has(scope.agentRevisionId);
        },
      },
    },
  );
  const namespace = kubernetesNamespaceName(tenant.id);
  const agentId = "agent-embedded-audit-predecessor";
  const suffix = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
  const gatewayName = `gateway-${suffix}`;
  const agentName = `agent-${suffix}`;
  const base = {
    namespaceId: tenant.id,
    agentId,
    configurationId: "cfg_00000000-0000-4000-8000-000000000088",
    configurationKind: "agent",
    configurationGeneration: 1,
    gatewayManagedMode: true,
    harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
    harnessAuth: embeddedAuth,
    credentialSources: [startupSource],
    compute: { id: driver.id, implementation: driver.implementation },
    servicePrincipalId: "service-principal-embedded-audit-predecessor",
    createdAt: tenant.createdAt,
    configuration: {
      agents: { defaults: { model: "openai/gpt-4.1" } },
      logging: { level: "info", consoleLevel: "info", consoleStyle: "json" },
      diagnostics: { otel: { logs: false } },
      gateway: {
        trustedProxies: ["10.42.0.0/16"],
        allowRealIpFallback: true,
        auth: {
          mode: "trusted-proxy",
          trustedProxy: { userHeader: "x-occ-identity", allowUsers: ["occ-workspace-files"] },
          identityScopes: { "occ-workspace-files": ["operator.admin"] },
        },
      },
    },
  };
  const oldRevision = { ...base, id: "rev_embedded_audit_old", revision: 7 };
  const replacement = { ...base, id: "rev_embedded_audit_new", revision: 8 };
  const tenantOwnership = { namespaceId: tenant.id };
  const gatewayOwnership = { namespaceId: tenant.id, agentId };
  const agentOwnership = {
    namespaceId: tenant.id,
    agentId,
    servicePrincipalId: replacement.servicePrincipalId,
  };
  const execution = { name: namespace, plane: "execution" };
  const { objects, key, save, clients } = createEmbeddedReplacementKubernetesFixture(
    tenant.id,
    gatewayName,
  );
  // Mirror Kubernetes stringData -> base64 data conversion and NetworkPolicy deletion.
  const createSecret = clients.core.createNamespacedSecret;
  clients.core.createNamespacedSecret = async ({ body }) => {
    const converted = structuredClone(body);
    if (converted.stringData) {
      converted.data = Object.fromEntries(
        Object.entries(converted.stringData).map(([k, v]) => [
          k,
          Buffer.from(String(v), "utf8").toString("base64"),
        ]),
      );
      delete converted.stringData;
    }
    return createSecret({ body: converted });
  };
  clients.networking.deleteNamespacedNetworkPolicy = async ({ name, body }) => {
    const objectKey = key("NetworkPolicy", name);
    assert.equal(objects.get(objectKey)?.metadata.uid, body.preconditions.uid);
    objects.delete(objectKey);
  };
  const patchConfigMap = clients.core.patchNamespacedConfigMap;
  clients.core.patchNamespacedConfigMap = async ({ body }) =>
    patchConfigMap({
      body: { ...body, metadata: { ...body.metadata, uid: `${body.metadata.name}-uid` } },
    });
  const patchNetworkPolicy = clients.networking.patchNamespacedNetworkPolicy;
  clients.networking.patchNamespacedNetworkPolicy = async ({ body }) =>
    patchNetworkPolicy({
      body: { ...body, metadata: { ...body.metadata, uid: `${body.metadata.name}-uid` } },
    });

  save({
    ...driver.manifest("v1", "Namespace", namespace, tenantOwnership),
    status: { phase: "Active" },
  });
  for (const policy of driver.networkPolicies(tenantOwnership, execution)) {
    save(policy);
  }
  save({
    ...driver.manifest("v1", "ServiceAccount", agentName, agentOwnership, execution),
    automountServiceAccountToken: false,
  });
  const oldAuditName = gatewayAuditSecretName(oldRevision);
  const newAuditName = gatewayAuditSecretName(replacement);
  const oldAuditOwnership = { ...agentOwnership, revisionId: oldRevision.id };
  const oldSecret = {
    ...driver.manifest("v1", "Secret", oldAuditName, oldAuditOwnership, execution),
    immutable: true,
    type: "Opaque",
    data: { token: Buffer.from(Buffer.alloc(32, 7).toString("base64url")).toString("base64") },
  };
  oldSecret.metadata.uid = `${oldAuditName}-uid`;
  save(oldSecret);
  for (const [apiVersion, kind, name] of [
    ["v1", "ConfigMap", `${oldAuditName}-ca`],
    ["networking.k8s.io/v1", "NetworkPolicy", `allow-${oldAuditName}`],
  ]) {
    const resource = driver.manifest(apiVersion, kind, name, oldAuditOwnership, execution);
    resource.metadata.uid = `${name}-uid`;
    save(resource);
  }
  const predecessorConfig = driver.gatewayConfiguration(oldRevision);
  const predecessorDeployment = driver.deployment({
    name: gatewayName,
    ownership: gatewayOwnership,
    namespace: execution,
    images: {
      runtime: "openclaw-enterprise/gateway-fixture:local",
      workspaceSetup: driver.options.images.gateway,
    },
    serviceAccountName: agentName,
    program: { kind: "gateway" },
    environment: {},
    loggingLevel: predecessorConfig.loggingLevel,
    configuration: predecessorConfig,
    embedded: true,
    workloadServicePrincipalId: oldRevision.servicePrincipalId,
    runtimeAuditCredentialId: oldSecret.metadata.uid,
    harnessAuth: driver.harnessAuthForRevision(oldRevision, authContext(oldRevision), {
      name: namespace,
      plane: "control",
    }),
  });
  save({
    ...predecessorDeployment,
    metadata: { ...predecessorDeployment.metadata, generation: 2 },
    status: { observedGeneration: 2, readyReplicas: 0 },
  });
  const gatewayService = driver.service(gatewayName, gatewayOwnership, execution, {
    "app.kubernetes.io/name": gatewayName,
  });
  gatewayService.metadata.uid = `${gatewayName}-uid`;
  save(gatewayService);
  const activeRoute = driver.gatewayRoute(oldRevision, gatewayOwnership, execution, gatewayService);
  activeRoute.metadata.uid = "route-uid";
  activeRoute.metadata.resourceVersion = "1";
  save(activeRoute);

  driver.apiClients = Promise.resolve(clients);
  admitRevisionHarness(driver, oldRevision);
  admitRevisionHarness(driver, replacement);

  await driver.prepareRevision(replacement, authContext(replacement));
  assert.deepEqual(
    removed,
    [],
    "predecessor audit grant stays active before replacement activation",
  );

  // Replacing the Recreate Gateway must revoke the predecessor's runtime audit grant
  // and delete its Secret, ConfigMap, and NetworkPolicy even if the new Gateway is not ready yet.
  await assert.rejects(
    driver.activateRevision(replacement, authContext(replacement)),
    /gateway is not ready/i,
  );
  assert.deepEqual(removed, [
    {
      namespaceId: tenant.id,
      agentId,
      agentRevisionId: oldRevision.id,
      runtimeSource: "openclaw",
    },
  ]);
  for (const [kind, name] of [
    ["Secret", oldAuditName],
    ["ConfigMap", `${oldAuditName}-ca`],
    ["NetworkPolicy", `allow-${oldAuditName}`],
  ]) {
    assert.equal(
      objects.has(key(kind, name)),
      false,
      `predecessor ${kind}/${name} must be removed`,
    );
  }
  for (const [kind, name] of [
    ["Secret", newAuditName],
    ["ConfigMap", `${newAuditName}-ca`],
    ["NetworkPolicy", `allow-${newAuditName}`],
  ]) {
    assert.equal(objects.has(key(kind, name)), true, `replacement ${kind}/${name} must remain`);
  }
  assert.equal(registered.length, 2);
  assert.deepEqual(registered[0], registered[1]);
  assert.equal(registered[0].agentRevisionId, replacement.id);
  assert.equal(
    objects.get(key("Deployment", gatewayName)).spec.template.metadata.annotations[
      "openclaw.dev/runtime-audit-credential"
    ],
    objects.get(key("Secret", newAuditName)).metadata.uid,
  );
});

test("staged Compute prepares mixed model and HTTP Plugin credential projections", async () => {
  // This exercises Compute with an admitted policy and controlled Drivers. It does not prove
  // that the Agent API can admit a Plugin Source or that OpenShell enforces the request.
  const graph = bundledImage("occ-plugin:microsoft-graph@1.0.1");
  assert.ok(graph && "skill" in graph);
  const slot = Object.keys(graph.credentials)[0];
  const sourceMetadata = {
    namespaceId: tenant.id,
    tokenServiceInstanceId: "tokens",
    state: "ready",
    createdAt: tenant.createdAt,
  };
  const pluginSource = {
    ...sourceMetadata,
    id: "cs_staged_graph",
    name: "Graph credential",
    type: "oauth2-refresh-token",
    credentialClientId: "graph-client",
    connectionTemplateId: "graph-template",
    consent: {
      kind: "connection_template",
      version: 1,
      ownerPrincipalId: "graph-user",
      requestedScopes: ["Calendars.Read"],
      grantedScopes: ["Calendars.Read"],
    },
  };
  const pluginGrant = {
    id: "graph-egress",
    binary: "/**",
    host: "graph.microsoft.com",
    ports: [{ from: 443, to: 443 }],
  };
  const pluginRequest = {
    binary: pluginGrant.binary,
    host: pluginGrant.host,
    ports: pluginGrant.ports,
    requestPolicy: { type: "http", method: "GET", path: "/v1.0/me/events" },
  };
  const pluginBinding = {
    bindingRef: "graph-default",
    sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: pluginSource.id },
    consumer: { kind: "plugin", pluginId: graph.id, requirement: slot, connection: "default" },
    projection: {
      environment: graph.credentials[slot].delivery.env,
    },
    injectionPolicy: {
      allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
    },
  };
  const stagedAuth = {
    method: "credential_source",
    sourceId: "cs_staged_model",
  };
  const modelGrant = {
    id: "model-egress",
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  const modelBinding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: stagedAuth.sourceId },
    consumer: { kind: "model", providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
    injectionPolicy: {
      allowedRequests: [
        {
          presentation: { header: "authorization" },
          binary: modelGrant.binary,
          host: modelGrant.host,
          ports: modelGrant.ports,
          requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
        },
      ],
    },
  };
  let target;
  let prepared;
  const removals = [];
  const bindings = [pluginBinding, modelBinding];
  const projections = bindings.map((binding) => ({
    bindingRef: binding.bindingRef,
    environment: binding.projection.environment,
    placeholder: { kind: "proxy", value: `controlled-${binding.bindingRef}` },
  }));
  let activeProjections = projections;
  const sandbox = {
    ...nativeSandboxIdentity(),
    async provisionHarness() {
      assert.fail("staged deployment must use the idle Sandbox path");
    },
    async provisionStagedHarness({ revision }) {
      target = {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        sandboxId: "mixed-sandbox",
      };
      return target;
    },
    async workspaceNodePeerLabels({ revision }) {
      return target ? supervisorPeerLabels(revision.id) : undefined;
    },
    async observeNetworkPolicy() {
      return { state: "applied", matches: true };
    },
    async prepareStagedHarness(_context, received) {
      prepared = received;
    },
    async activateStagedHarness() {},
    async harnessStatus() {
      return { state: "starting" };
    },
  };
  const proxy = {
    id: sandbox.id,
    implementation: sandbox.implementation,
    capability: "credential_proxy",
    async retireSource() {},
    async deployProxy() {
      return {};
    },
    async configureDeployment() {
      assert.fail("Worker owns credential configuration");
    },
    async getDeploymentStatus() {
      return { state: "ready" };
    },
    async removeDeployment(_context, removal) {
      removals.push(removal);
    },
  };
  const registration = {
    ref: {
      id: sandbox.id,
      implementation: sandbox.implementation,
      configurationId: "a".repeat(64),
    },
    require(capability) {
      return capability === "sandbox" ? sandbox : proxy;
    },
  };
  const harnessAuth = stagedAuth;
  const context = {
    harnessAuth,
    async configureCredentialDeployment(configuration) {
      assert.deepEqual(configuration.targetRef, target);
      return { credentialProjections: activeProjections };
    },
  };
  const fixture = dedicatedFirstDeployFixture({
    sandboxDriver: sandbox,
    credentialDeliveryRegistration: registration,
    context,
    revision: {
      ...nativeSandboxRevision(sandbox.id),
      agentId: "agent-mixed",
      harnessAuth,
      credentialSources: [
        {
          sourceId: pluginSource.id,
          sourceType: pluginSource.type,
          tokenServiceInstanceId: "tokens",
          connectionTemplate: { id: pluginSource.connectionTemplateId, version: 1 },
        },
        {
          sourceId: stagedAuth.sourceId,
          sourceType: "static",
          tokenServiceInstanceId: "tokens",
        },
      ],
      plugins: {
        driver: { id: "openclaw-plugin", implementation: "occ/openclaw-plugin" },
        plugins: {
          [graph.id]: {
            enabled: true,
            releaseSha256: graph.digest,
            driverPolicy: { credentials: { [slot]: pluginSource.id } },
          },
        },
      },
      sandboxPolicy: {
        driverId: sandbox.id,
        implementation: sandbox.implementation,
        version: 1,
        defaults: {},
        additions: [modelGrant],
      },
      credentialDeployment: {
        proxyDriverId: proxy.id,
        driver: registration.ref,
        networkAccessPolicy: {
          allowed: [
            { binary: modelGrant.binary, host: modelGrant.host, ports: modelGrant.ports },
            pluginRequest,
          ],
        },
        bindings,
      },
    },
  });
  // A staged model must not fall back to direct startup if the saved deployment
  // disappears or keeps only the optional Plugin binding.
  await assert.rejects(
    fixture.driver.prepareRevision(
      { ...fixture.revision, credentialDeployment: undefined },
      context,
    ),
    /require staged credential delivery/,
  );
  await assert.rejects(
    fixture.driver.prepareRevision(
      {
        ...fixture.revision,
        credentialDeployment: {
          ...fixture.revision.credentialDeployment,
          bindings: [pluginBinding],
        },
      },
      context,
    ),
    /Invalid staged credential deployment admission/,
  );
  // The Plugin's Template is not a license to treat an unrelated OAuth account as a model key.
  await assert.rejects(
    fixture.driver.prepareRevision(
      {
        ...fixture.revision,
        credentialSources: fixture.revision.credentialSources.map((snapshot) =>
          snapshot.sourceId === stagedAuth.sourceId
            ? { ...snapshot, sourceType: "oauth2-refresh-token" }
            : snapshot,
        ),
      },
      context,
    ),
    /model credential does not match the saved provider/,
  );
  assert.equal(target, undefined);
  // A staged Proxy admission cannot include the direct startup recipient.
  assert.throws(
    () =>
      fixture.driver.validateExecutionAdmission(
        {
          ...fixture.revision,
          harnessAuth: { ...fixture.revision.harnessAuth, startup: apiKeyAuth.startup },
        },
        registration,
      ),
    /Invalid staged credential deployment admission/,
  );
  await fixture.prepare();
  fixture.markReady(fixture.gatewayName);
  const result = await fixture.prepare();
  assert.equal(result.preparedForCredentialActivation, true);
  assert.deepEqual(prepared, projections);

  // A Source withdrawal and a replay both cover only that Source's admitted bindings.
  const { driver, revision } = fixture;
  const signal = AbortSignal.timeout(5_000);
  await assert.rejects(
    driver.withdrawCredentialSource(revision, { ...pluginSource, namespaceId: "other" }, signal),
    { code: "CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT" },
  );
  const withdrawn = { sourceId: pluginSource.id, state: "revoked" };
  assert.deepEqual(
    await driver.withdrawCredentialSource(revision, pluginSource, signal),
    withdrawn,
  );
  assert.deepEqual(
    await driver.withdrawCredentialSource(revision, pluginSource, signal),
    withdrawn,
  );
  const removal = {
    targetRef: target,
    bindingRefs: [pluginBinding.bindingRef],
  };
  assert.deepEqual(removals, [removal, removal]);

  // The trusted Worker omits the withdrawn optional binding on the next reconciliation.
  activeProjections = projections.filter(
    ({ bindingRef }) => bindingRef !== pluginBinding.bindingRef,
  );
  const continued = await fixture.prepare();
  assert.equal(continued.preparedForCredentialActivation, true);
  assert.deepEqual(prepared, activeProjections);
});

test("staged Compute prepares an idle target, activates the Harness, and publishes only after readiness", async () => {
  // The real Compute path uses controlled Sandbox and Proxy Drivers; these observations do not
  // establish native Provider readiness, Kubernetes behavior, or a real Harness execution.
  const auth = {
    method: "credential_source",
    sourceId: "cs_staged_model",
  };
  const grant = {
    id: "model-egress",
    binary: "/usr/local/bin/node",
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
  };
  const request = {
    binary: grant.binary,
    host: grant.host,
    ports: grant.ports,
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  const binding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: auth.sourceId },
    consumer: { kind: "model", providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
    injectionPolicy: {
      allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
    },
  };
  const projection = {
    bindingRef: binding.bindingRef,
    environment: binding.projection.environment,
    placeholder: { kind: "runtime" },
  };
  const events = [];
  let sandboxReady = false;
  let networkReady = true;
  let networkMatches = false;
  let proxyReady = true;
  let proxyFailureCode;
  let workspaceRefused = false;
  let started = false;
  let provisioned = false;
  let workloadLabels;
  let targetRef;
  let boundRemovalFailure;
  let removedTarget;
  const auditEnrollments = [];
  const sandboxDriver = {
    ...nativeSandboxIdentity(),
    async workspaceNodePeerLabels({ revision }) {
      return provisioned ? supervisorPeerLabels(revision.id) : undefined;
    },
    async provisionHarness() {
      assert.fail("staged deployment cannot use ordinary Sandbox provisioning");
    },
    validateWorkspaceSetup() {},
    async provisionStagedHarness({ revision, requirements }) {
      events.push("provision-idle");
      provisioned = true;
      workloadLabels = requirements.labels;
      targetRef = {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        sandboxId: "sandbox-1",
      };
      return targetRef;
    },
    async enrollStagedHarnessAudit({ revision }, sandboxId) {
      assert.equal(revision.id, targetRef.revisionId);
      auditEnrollments.push(sandboxId);
    },
    async observeNetworkPolicy() {
      events.push("network-status");
      return {
        state: networkReady ? "applied" : "pending",
        matches: networkMatches,
        resourceVersion: "1",
        policyVersion: "1",
      };
    },
    async applyNetworkPolicy() {
      events.push("apply-network");
      networkMatches = true;
    },
    async prepareStagedHarness(context, projections) {
      if (started) {
        return;
      }
      if (!sandboxReady) {
        throw new ActivationPendingError(
          "CREDENTIAL_ACTIVATION_PENDING",
          "The idle Sandbox is still pending initial workspace setup.",
        );
      }
      if (workspaceRefused) {
        throw new SandboxWorkspaceSetupRefusedError("Initial workspace was refused.");
      }
      assert.ok(context.requirements.workspaceSetup);
      events.push("workspace-setup");
      events.push("prepare-launch");
      assert.deepEqual(projections, [projection]);
      assert.equal(started, false, "preparation must not start the Harness");
    },
    async activateStagedHarness() {
      events.push("activate");
      started = true;
    },
    async harnessStatus() {
      // A native OpenClaw worker connects outward and never serves this inbound handshake.
      return { state: "starting" };
    },
    async withdrawHarnessExposure() {
      events.push("withdraw");
    },
    async cleanup() {
      events.push("sandbox-cleanup");
      state.providerPod = undefined;
    },
  };
  const proxyDriver = {
    id: sandboxDriver.id,
    implementation: sandboxDriver.implementation,
    capability: "credential_proxy",
    async retireSource() {},
    async deployProxy() {
      events.push("deploy-proxy");
      return {};
    },
    async configureDeployment() {
      assert.fail("only the Worker may configure credential bindings");
    },
    async getDeploymentStatus() {
      events.push("proxy-status");
      if (proxyFailureCode !== undefined) {
        return { state: "failed", code: proxyFailureCode };
      }
      if (proxyReady) {
        events.push("proxy-ready");
      }
      return { state: proxyReady ? "ready" : "pending" };
    },
    async removeDeployment(_context, removal) {
      events.push("remove-bound");
      removedTarget = removal.targetRef;
      assert.equal(
        removal.bindingRefs,
        undefined,
        "Stop removes the whole deployment after Sandbox cleanup",
      );
      if (boundRemovalFailure !== undefined) {
        throw boundRemovalFailure;
      }
    },
  };
  const selectedOwner = {
    ref: {
      id: sandboxDriver.id,
      implementation: sandboxDriver.implementation,
      configurationId: "a".repeat(64),
    },
    require(capability) {
      return capability === "sandbox" ? sandboxDriver : proxyDriver;
    },
  };
  const context = {
    harnessAuth: auth,
    workspaceSetup: {
      id: "setup-staged",
      namespaceId: tenant.id,
      agentId: "agent-staged",
      files: { "AGENTS.md": "initial workspace" },
      completed: false,
    },
    async configureCredentialDeployment(configuration) {
      events.push("configure-proxy");
      assert.deepEqual(configuration.targetRef, targetRef);
      return { credentialProjections: [projection] };
    },
  };
  const stagedRevision = {
    ...nativeSandboxRevision(sandboxDriver.id),
    agentId: context.workspaceSetup.agentId,
    harnessAuth: auth,
    credentialSources: [
      { sourceId: auth.sourceId, sourceType: "static", tokenServiceInstanceId: "tokens" },
    ],
    sandboxPolicy: {
      driverId: sandboxDriver.id,
      implementation: sandboxDriver.implementation,
      version: 1,
      defaults: {},
      additions: [grant],
    },
    credentialDeployment: {
      proxyDriverId: proxyDriver.id,
      driver: selectedOwner.ref,
      networkAccessPolicy: {
        allowed: [{ binary: grant.binary, host: grant.host, ports: grant.ports }],
      },
      bindings: [binding],
    },
  };
  const mismatched = dedicatedFirstDeployFixture({
    sandboxDriver,
    credentialDeliveryRegistration: selectedOwner,
    context,
    revision: {
      ...stagedRevision,
      credentialDeployment: {
        ...stagedRevision.credentialDeployment,
        bindings: [{ ...binding, consumer: { kind: "model", providerId: "unselected" } }],
      },
    },
  });
  await assert.rejects(mismatched.prepare(), /staged model binding does not match/);

  const replacementOwner = {
    ...selectedOwner,
    ref: { ...selectedOwner.ref, configurationId: "b".repeat(64) },
  };
  const replacement = dedicatedFirstDeployFixture({
    sandboxDriver,
    credentialDeliveryRegistration: replacementOwner,
    context,
    revision: stagedRevision,
  });
  await assert.rejects(
    replacement.prepare(),
    /admitted staged credential composition is unavailable/,
  );
  assert.equal(events.includes("deploy-proxy"), false);

  const {
    driver,
    gatewayName,
    key,
    markReady,
    namespace,
    objects,
    prepare,
    read,
    revision,
    state,
  } = dedicatedFirstDeployFixture({
    sandboxDriver,
    credentialDeliveryRegistration: selectedOwner,
    context,
    revision: stagedRevision,
  });
  const routedGateway = routedGatewayConfiguration();
  revision.configuration = {
    ...revision.configuration,
    gateway: {
      ...revision.configuration.gateway,
      ...routedGateway,
      auth: {
        ...routedGateway.auth,
        trustedProxy: {
          ...routedGateway.auth.trustedProxy,
          ...revision.configuration.gateway.auth.trustedProxy,
        },
      },
      controlUi: { enabled: true, allowedOrigins: ["https://agent.example.test"] },
    },
  };
  assert.ok(driver.getGatewayBrowserEndpoint(revision));
  const chatName = `chat-${digest(revision.agentId)}-rev-${digest(revision.id)}`;
  const createSetup = driver.nodeEnrollment.createSetup.bind(driver.nodeEnrollment);
  driver.nodeEnrollment.createSetup = async (operatorUrl, nodeUrl, signal) => {
    const route = objects.get(key("HTTPRoute", gatewayName));
    assert.ok(route, "node enrollment needs the authenticated operator route");
    assert.equal(operatorUrl, driver.getGatewayEndpoint(revision));
    assert.equal(nodeUrl, `${operatorUrl}/node`);
    assert.equal(route.spec.parentRefs[0].sectionName, "https");
    assert.equal(objects.has(key("SecurityPolicy", gatewayName)), false);
    assert.equal(
      route.spec.rules.some((rule) =>
        rule.matches.some(({ path }) => path.value.startsWith("/native-browser/")),
      ),
      false,
    );
    const headers = route.spec.rules[0].filters.find(
      ({ type }) => type === "RequestHeaderModifier",
    ).requestHeaderModifier;
    assert.ok(
      headers.set.some(
        ({ name, value }) => name === "x-occ-identity" && value === "occ-workspace-files",
      ),
    );
    assert.ok(
      headers.set.some(
        ({ name, value }) => name === "x-openclaw-scopes" && value === "operator.admin",
      ),
    );
    assert.ok(
      headers.set.some(
        ({ name, value }) =>
          name === "x-real-ip" && value === "%DOWNSTREAM_DIRECT_REMOTE_ADDRESS_WITHOUT_PORT%",
      ),
    );
    assert.ok(headers.remove.includes("authorization"));
    assert.ok(headers.remove.includes("cookie"));
    assert.equal(objects.has(key("HTTPRoute", chatName)), false);
    events.push("node-setup-route");
    return createSetup(operatorUrl, nodeUrl, signal);
  };
  assert.doesNotThrow(() => driver.validateExecutionAdmission(revision, selectedOwner));
  assert.equal((await prepare()).ready, false);
  assert.equal(objects.has(key("HTTPRoute", gatewayName)), true);
  assert.equal(objects.has(key("HTTPRoute", chatName)), false);
  markReady(gatewayName);

  // Proxy and network readiness do not allow launch while the idle Sandbox cannot run setup.
  const pendingSetup = await prepare();
  assert.equal(pendingSetup.ready, false);
  assert.equal(pendingSetup.pendingReason, "CREDENTIAL_ACTIVATION_PENDING");
  assert.equal(pendingSetup.preparedForCredentialActivation, undefined);
  assert.ok(events.includes("proxy-ready"));
  assert.equal(events.includes("workspace-setup"), false, "the first Sandbox was pending");
  proxyFailureCode = "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED";
  await assert.rejects(prepare(), {
    name: "CredentialDeploymentFailedError",
    code: proxyFailureCode,
  });
  proxyFailureCode = undefined;
  sandboxReady = true;
  proxyReady = false;
  assert.equal((await prepare()).ready, false);
  networkReady = false;
  proxyReady = true;
  assert.equal((await prepare()).ready, false);
  assert.equal(events.includes("prepare-launch"), false);
  networkReady = true;
  workspaceRefused = true;
  assert.equal((await prepare()).runtimeFailure.code, "WORKSPACE_SETUP_REFUSED");
  workspaceRefused = false;
  const prepared = await prepare();
  assert.equal(prepared.preparedForCredentialActivation, true);
  assert.ok(events.includes("workspace-setup"), "the ready Sandbox must initialize its workspace");
  assert.equal(started, false);
  assert.deepEqual(events.slice(0, 4), [
    "node-setup-route",
    "deploy-proxy",
    "provision-idle",
    "configure-proxy",
  ]);
  assert.ok(events.indexOf("configure-proxy") < events.indexOf("network-status"));
  assert.ok(events.indexOf("network-status") < events.indexOf("apply-network"));
  assert.ok(events.indexOf("apply-network") < events.indexOf("proxy-ready"));
  assert.ok(events.indexOf("apply-network") < events.lastIndexOf("prepare-launch"));
  assert.ok(events.indexOf("workspace-setup") < events.lastIndexOf("prepare-launch"));
  assert.ok(events.lastIndexOf("network-status") < events.lastIndexOf("prepare-launch"));
  assert.ok(events.lastIndexOf("proxy-status") < events.lastIndexOf("prepare-launch"));
  assert.equal(objects.has(key("HTTPRoute", gatewayName)), true);
  assert.equal(objects.has(key("HTTPRoute", chatName)), false);
  assert.equal(events.filter((event) => event === "provision-idle").length, 1);
  // Later passes find the retained target and bind it for audit again (audit turned on again).
  assert.ok(auditEnrollments.length >= 5);
  assert.ok(auditEnrollments.every((sandboxId) => sandboxId === "sandbox-1"));

  // Activation starts the Harness, but cannot publish until ordinary Harness and node readiness.
  await assert.rejects(driver.activateRevision(revision, context), {
    code: "CREDENTIAL_ACTIVATION_PENDING",
  });
  assert.equal(started, true);
  assert.ok(events.indexOf("workspace-setup") < events.indexOf("activate"));
  assert.equal(objects.has(key("HTTPRoute", gatewayName)), true);
  assert.equal(objects.has(key("HTTPRoute", chatName)), false);
  state.providerPod = readyNativeHarnessPod(namespace, workloadLabels);
  state.connected = true;
  assert.equal(
    read("Secret", driver.workspaceNodeName(revision)).data.enrolledRevisionId,
    undefined,
    "the connected node has not yet been credited to this revision",
  );
  await assert.rejects(driver.activateRevision(revision, context), {
    code: "CREDENTIAL_ACTIVATION_PENDING",
  });
  const nodeSecret = read("Secret", driver.workspaceNodeName(revision));
  assert.equal(
    Buffer.from(nodeSecret.data.enrolledRevisionId ?? "", "base64").toString("utf8"),
    revision.id,
    "postactivation readiness must record the connected node for this revision",
  );
  assert.equal(objects.has(key("HTTPRoute", chatName)), false);
  assert.equal((await prepare()).ready, false, "the Gateway must apply the node binding");
  markReady(gatewayName);
  state.gatewayWorkspaceNodeId = "node-1";
  assert.equal((await prepare()).ready, true);
  // The Gateway serves this revision and holds its browser credential, but activation has not
  // published the browser rules. The endpoint would answer 404, so no transport resolves.
  const browserRequest = () =>
    driver.getGatewayBrowserRequest(
      revision,
      { installationId: "installation-a", principalId: "principal-a", mode: "admin" },
      AbortSignal.timeout(1000),
    );
  // The fixed message names the route, so operator logs do not point at the credential.
  await assert.rejects(browserRequest(), {
    name: "DependencyUnavailableError",
    message: "The Agent browser route is unpublished.",
  });
  await driver.activateRevision(revision, context);
  assert.equal((await browserRequest()).endpoint, driver.getGatewayBrowserEndpoint(revision));
  assert.equal(objects.has(key("HTTPRoute", gatewayName)), true);
  assert.equal(objects.has(key("HTTPRoute", chatName)), true);
  assert.ok(
    objects
      .get(key("HTTPRoute", gatewayName))
      .spec.rules.some((rule) =>
        rule.matches.some(({ path }) => path.value.startsWith("/native-browser/")),
      ),
  );
  // The Gateway API CRD defaults HTTPRoute backend weights on reads from the API server.
  for (const rule of objects.get(key("HTTPRoute", gatewayName)).spec.rules) {
    for (const backend of rule.backendRefs) {
      backend.weight = 1;
    }
  }
  await prepare();
  const reconciledOperatorRoute = objects.get(key("HTTPRoute", gatewayName));
  const browserPath = new URL(driver.getGatewayBrowserEndpoint(revision)).pathname;
  assert.equal(
    reconciledOperatorRoute.metadata.annotations["openclaw.dev/agent-revision-id"],
    revision.id,
  );
  for (const [type, value] of [
    ["Exact", browserPath],
    ["PathPrefix", `${browserPath}/`],
  ]) {
    assert.ok(
      reconciledOperatorRoute.spec.rules.some((rule) =>
        rule.matches.some(({ path }) => path.type === type && path.value === value),
      ),
      "reconciliation must preserve the published delegated browser route",
    );
  }
  assert.equal((await browserRequest()).endpoint, driver.getGatewayBrowserEndpoint(revision));

  // Stop removes the Harness before its target-bound Proxy deployment. A real Proxy failure
  // retains only the target ID so a later ordinary Stop can retry the removal.
  const targetName = driver.credentialDeploymentTargetName(revision);
  boundRemovalFailure = new Error("bound Proxy removal failed");
  await assert.rejects(
    withYieldingComputeStop(() => driver.stopRevision(revision)),
    /bound Proxy removal failed/,
  );
  assert.equal(objects.has(key("HTTPRoute", gatewayName)), false);
  assert.deepEqual(removedTarget, targetRef);
  assert.equal(read("ConfigMap", targetName).data.sandboxId, targetRef.sandboxId);
  assert.ok(events.lastIndexOf("sandbox-cleanup") < events.lastIndexOf("remove-bound"));
  boundRemovalFailure = undefined;
  await withYieldingComputeStop(() => driver.stopRevision(revision));
  assert.equal(objects.has(key("ConfigMap", targetName)), false);
});

test("a recorded staged Driver survives a configuration change only with the same identity and implementation", () => {
  const current = {
    id: "openshell-sandbox",
    implementation: "openshell",
    configurationId: "a".repeat(64),
  };
  const reconfigured = { ...current, configurationId: "b".repeat(64) };
  const matchesCurrent = (recorded) => sameStagedDriverAcrossConfiguration(recorded, current);
  assert.equal(matchesCurrent(current), true);
  assert.equal(matchesCurrent(reconfigured), true);
  assert.equal(matchesCurrent({ ...reconfigured, id: "other-sandbox" }), false);
  assert.equal(matchesCurrent({ ...reconfigured, implementation: "strands-box" }), false);
  assert.equal(matchesCurrent({ ...current, configurationId: "B".repeat(64) }), false);
  assert.equal(matchesCurrent({ ...current, configurationId: "a".repeat(63) }), false);
  assert.equal(matchesCurrent(undefined), false);
  assert.equal(sameStagedDriverAcrossConfiguration(reconfigured, undefined), false);
});

function stagedDriverSelection(sandboxDriver, proxyDriver, configurationId) {
  return {
    sandboxDriver,
    credentialDeliveryRegistration: {
      ref: {
        id: sandboxDriver.id,
        implementation: sandboxDriver.implementation,
        configurationId,
      },
      require(capability) {
        return capability === "sandbox" ? sandboxDriver : proxyDriver;
      },
    },
  };
}

function stagedReconfigurationDrivers() {
  const events = [];
  const targets = { provisioned: undefined, removed: undefined };
  const sandboxDriver = {
    ...nativeSandboxIdentity(),
    async workspaceNodePeerLabels({ revision }) {
      return targets.provisioned ? supervisorPeerLabels(revision.id) : undefined;
    },
    async provisionHarness() {
      assert.fail("staged deployment cannot use ordinary Sandbox provisioning");
    },
    validateWorkspaceSetup() {},
    async provisionStagedHarness({ revision }) {
      events.push("provision-idle");
      targets.provisioned = {
        namespaceId: revision.namespaceId,
        agentId: revision.agentId,
        revisionId: revision.id,
        sandboxId: "sandbox-reconfig-1",
      };
      return targets.provisioned;
    },
    async observeNetworkPolicy() {
      return { state: "applied", matches: true, resourceVersion: "1", policyVersion: "1" };
    },
    async applyNetworkPolicy() {},
    async prepareStagedHarness() {
      events.push("prepare-launch");
    },
    async activateStagedHarness() {
      events.push("activate");
    },
    async harnessStatus() {
      return { state: "starting" };
    },
    async observeHarness() {
      events.push("observe");
      return { state: "running" };
    },
    async withdrawHarnessExposure() {
      events.push("withdraw-exposure");
    },
    async cleanup() {
      events.push("sandbox-cleanup");
    },
  };
  const proxyDriver = {
    id: sandboxDriver.id,
    implementation: sandboxDriver.implementation,
    capability: "credential_proxy",
    async retireSource() {},
    async deployProxy() {
      events.push("deploy-proxy");
      return {};
    },
    async configureDeployment() {
      assert.fail("only the Worker may configure credential bindings");
    },
    async getDeploymentStatus() {
      return { state: "ready" };
    },
    async removeDeployment(_context, removal) {
      events.push("remove-bound");
      targets.removed = removal.targetRef;
    },
  };
  return { sandboxDriver, proxyDriver, events, targets };
}

function stagedReconfigurationFixture(sandboxDriver, proxyDriver) {
  const auth = {
    method: "credential_source",
    sourceId: "cs_reconfig_model",
  };
  const request = {
    binary: ANY_EXECUTABLE,
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
  };
  const binding = {
    bindingRef: "model",
    sourceRef: { kind: "credential_source", namespaceId: tenant.id, id: auth.sourceId },
    consumer: { kind: "model", providerId: "openai" },
    projection: { environment: "OPENAI_API_KEY" },
    injectionPolicy: {
      allowedRequests: [{ ...request, presentation: { header: "authorization" } }],
    },
  };
  const projection = {
    bindingRef: binding.bindingRef,
    environment: binding.projection.environment,
    placeholder: { kind: "proxy", value: "proxy-placeholder" },
  };
  const original = stagedDriverSelection(sandboxDriver, proxyDriver, "a".repeat(64));
  const context = {
    harnessAuth: auth,
    async configureCredentialDeployment() {
      return { credentialProjections: [projection] };
    },
  };
  const revision = {
    ...nativeSandboxRevision(sandboxDriver.id),
    agentId: "agent-reconfig",
    harnessAuth: auth,
    credentialSources: [
      { sourceId: auth.sourceId, sourceType: "static", tokenServiceInstanceId: "tokens" },
    ],
    sandboxPolicy: {
      driverId: sandboxDriver.id,
      implementation: sandboxDriver.implementation,
      version: 1,
      defaults: {},
      additions: [],
    },
    credentialDeployment: {
      proxyDriverId: proxyDriver.id,
      driver: original.credentialDeliveryRegistration.ref,
      networkAccessPolicy: { allowed: [request] },
      bindings: [binding],
    },
  };
  return dedicatedFirstDeployFixture({ ...original, context, revision });
}

test("Credential Proxy reconfiguration refuses launch of older revisions while allowing stop, retire, and cleanup", async () => {
  const { sandboxDriver, proxyDriver, events, targets } = stagedReconfigurationDrivers();
  const {
    driver,
    gatewayName,
    key,
    markReady,
    objects,
    clients,
    prepare,
    read,
    revision,
    context,
  } = stagedReconfigurationFixture(sandboxDriver, proxyDriver);
  await prepare();
  markReady(gatewayName);
  const prepared = await prepare();
  assert.equal(prepared.preparedForCredentialActivation, true);
  const targetName = driver.credentialDeploymentTargetName(revision);
  assert.equal(read("ConfigMap", targetName).data.sandboxId, targets.provisioned.sandboxId);
  assert.equal(objects.has(key("Deployment", gatewayName)), true);

  const makeDriver = (selection) => {
    const next = new KubernetesComputeDriver(
      routedOptions({
        runtime: {
          transportSecretPrefix: "transport",
          gatewayStorageClassName: "local-path",
        },
      }),
      selection,
    );
    next.apiClients = Promise.resolve(clients);
    return next;
  };

  // A new configuration of the same Driver can clean up the recorded revision.
  // Launch and observation still require the original registration.
  const reconfiguredDriver = makeDriver(
    stagedDriverSelection(sandboxDriver, proxyDriver, "b".repeat(64)),
  );
  const eventsBeforeRefused = events.length;
  await assert.rejects(
    reconfiguredDriver.prepareRevision(revision, context),
    /admitted staged credential composition is unavailable/,
  );
  await assert.rejects(
    reconfiguredDriver.activateRevision(revision, context),
    /admitted staged credential composition is unavailable/,
  );
  await assert.rejects(
    reconfiguredDriver.observeRevision(revision, new AbortController().signal),
    /pinned to another staged Driver registration/,
  );
  assert.equal(events.length, eventsBeforeRefused);

  await reconfiguredDriver.withdrawHarnessExposure(revision, new AbortController().signal);
  assert.equal(events.at(-1), "withdraw-exposure");

  await withYieldingComputeStop(() => reconfiguredDriver.stopRevision(revision));
  assert.deepEqual(targets.removed, targets.provisioned);
  assert.equal(objects.has(key("Deployment", gatewayName)), false);
  assert.equal(objects.has(key("ConfigMap", targetName)), false);
  assert.ok(events.includes("sandbox-cleanup"));
  assert.ok(events.includes("remove-bound"));

  const eventsBeforeRetire = events.length;
  await reconfiguredDriver.retireRevision(revision);
  assert.deepEqual(events.slice(eventsBeforeRetire), ["sandbox-cleanup"]);

  const withIdentity = (identity, configurationId) =>
    stagedDriverSelection(
      { ...sandboxDriver, ...identity },
      { ...proxyDriver, ...identity },
      configurationId,
    );
  const assertCleanupRefused = async (selection, expected) => {
    const next = makeDriver(selection);
    await assert.rejects(next.stopRevision(revision), expected);
    await assert.rejects(next.retireRevision(revision), expected);
  };

  await assertCleanupRefused(
    withIdentity({ implementation: "strands-box" }, "c".repeat(64)),
    /pinned to another staged Driver registration/,
  );
  await assertCleanupRefused(
    withIdentity({ id: "other-sandbox-driver" }, "d".repeat(64)),
    /pinned to another SandboxDriver/,
  );
  await assertCleanupRefused(
    { sandboxDriver, credentialDeliveryRegistration: undefined },
    /pinned to another staged Driver registration/,
  );
});

function sharedOpenAiFixture(configuration, modelProtocol) {
  return dedicatedFirstDeployFixture({
    modelEndpoint: "https://models.example.test/v1",
    modelProtocol,
    revision: {
      harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
      configuration,
      plugins: undefined,
    },
  });
}

async function prepareProviders(fixture) {
  await fixture.prepare();
  const rendered = [...fixture.objects.values()].filter(
    (object) => object.kind === "ConfigMap" && object.data?.["openclaw.json"] !== undefined,
  );
  assert.equal(rendered.length, 1);
  return JSON.parse(rendered[0].data["openclaw.json"]).models.providers;
}

test("shared providers render OpenClaw adapters and refuse unsupported Codex protocols", async () => {
  for (const protocol of ["openai-responses", "openai-completions"]) {
    const configuration = createHarnessConfiguration("openclaw", "gpt-5");
    configuration.models.providers.openai.api = protocol;
    const fixture = sharedOpenAiFixture(configuration, protocol);
    const { openai: provider } = await prepareProviders(fixture);
    assert.equal(provider.baseUrl, "https://models.example.test/v1");
    assert.equal(provider.api, protocol);
    assert.equal(
      fixture.revision.configuration.models.providers.openai.baseUrl,
      "https://api.openai.com/v1",
    );
  }
  assert.throws(
    () =>
      dedicatedFirstDeployFixture({
        modelEndpoint: "https://models.example.test/v1",
        modelProtocol: "openai-completions",
      }),
    /Codex requires runtime.modelProvider.protocol to be openai-responses/,
  );
});

function subagentConfiguration(baseUrl) {
  const configuration = createHarnessConfiguration("openclaw", "gpt-5");
  configuration.agents.defaults.subagents = { model: "openai/gpt-4.1" };
  configuration.agents.defaults.models["openai/gpt-4.1"] = { agentRuntime: { id: "openclaw" } };
  configuration.models.providers.openai.models.push({
    ...configuration.models.providers.openai.models[0],
    id: "gpt-4.1",
    baseUrl,
  });
  return configuration;
}

test("embedded subagent model rows cannot override the shared provider destination", async () => {
  // The primary inherits the provider URL. Only the subagent spells out the default endpoint.
  const source = subagentConfiguration("https://API.OpenAI.com:443/v1/");
  const authored = structuredClone(source.models.providers.openai);
  const admitted = sharedOpenAiFixture(source, "openai-responses");
  const { openai } = await prepareProviders(admitted);
  assert.equal(openai.baseUrl, "https://models.example.test/v1");
  assert.deepEqual(openai.models, [
    authored.models[0],
    { ...authored.models[1], baseUrl: "https://models.example.test/v1" },
  ]);
  assert.equal(Object.hasOwn(openai.models[0], "baseUrl"), false);
  assert.deepEqual(source.models.providers.openai, authored);
  assert.deepEqual(admitted.revision.configuration.models.providers.openai, authored);

  // Tamper with a separately admitted revision before its first preparation.
  const configuration = subagentConfiguration("https://api.openai.com/v1");
  const fixture = dedicatedFirstDeployFixture({
    modelEndpoint: "https://models.example.test/v1",
    revision: {
      harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
      configuration,
      plugins: undefined,
    },
  });
  fixture.revision.configuration.models.providers.openai.models[1].baseUrl =
    "https://other.example.test/v1";
  const before = structuredClone([...fixture.objects]);
  await assert.rejects(fixture.prepare(), /OpenAI model baseUrl must match the resolved Harness/);
  assert.deepEqual([...fixture.objects], before, "refuse before credential or workload writes");
});

test("shared OpenAI provider leaves a roster-selected Anthropic provider unchanged", async () => {
  const configuration = createHarnessConfiguration("openclaw", "gpt-5");
  delete configuration.agents.defaults.model;
  configuration.agents.defaults.models = {
    "anthropic/claude-fixture": { agentRuntime: { id: "openclaw" } },
  };
  configuration.agents.entries = { main: { model: "anthropic/claude-fixture" } };
  configuration.models.providers.openai.baseUrl = "https://unselected.example.test/v1";
  configuration.models.providers.anthropic = {
    baseUrl: "https://api.anthropic.com",
    api: "anthropic-messages",
    models: [{ id: "claude-fixture", name: "Fixture" }],
  };
  const fixture = dedicatedFirstDeployFixture({
    modelEndpoint: "https://models.example.test/v1",
    revision: {
      harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
      configuration,
      plugins: undefined,
    },
  });
  const providers = await prepareProviders(fixture);
  assert.equal(providers.anthropic.baseUrl, "https://api.anthropic.com");
  assert.equal(providers.openai.baseUrl, "https://unselected.example.test/v1");
  assert.doesNotMatch(fixture.revision.compute.admission ?? "", /model-provider:/);
});

test("invalid runtime snapshots cannot fall back to current images", async () => {
  for (const runtimeInputs of ["planned-runtime:v2:{}", "planned-runtime:v1:{}", "malformed"]) {
    const fixture = dedicatedFirstDeployFixture();
    fixture.revision.compute.runtimeInputs = runtimeInputs;
    await assert.rejects(fixture.prepare(), /runtime admission is invalid/);
    assert.equal(fixture.templates.length, 0);
  }
});

test("admitted dedicated runtimes keep their images across maintenance and activation", async () => {
  const fixture = dedicatedFirstDeployFixture();
  await fixture.prepare();
  fixture.markReady(fixture.gatewayName);
  await fixture.prepare();
  fixture.markReady(fixture.agentName);
  fixture.state.connected = true;
  assert.equal((await fixture.prepare()).ready, true);
  const starts = fixture.templates.length;
  const before = [fixture.gatewayName, fixture.agentName].map((name) =>
    structuredClone(fixture.read("Deployment", name).spec.template),
  );
  const reloaded = new KubernetesComputeDriver(
    {
      ...fixture.driver.options,
      images: {
        ...fixture.driver.options.images,
        gateway: "openclaw-enterprise/gateway-fixture:candidate",
        agent: "openclaw-enterprise/agent-fixture:candidate",
      },
    },
    { nodeEnrollment: fixture.driver.nodeEnrollment },
  );
  reloaded.apiClients = Promise.resolve(fixture.clients);
  assert.equal(
    (await reloaded.prepareRevision(fixture.revision, authContext(fixture.revision))).ready,
    true,
  );
  await reloaded.activateRevision(fixture.revision, authContext(fixture.revision));
  assert.deepEqual(
    [fixture.gatewayName, fixture.agentName].map(
      (name) => fixture.read("Deployment", name).spec.template,
    ),
    before,
  );
  assert.equal(fixture.templates.length, starts, "maintenance must not restart either workload");
});

test("an enforced digest policy rejects previously admitted tags before reconciliation", async () => {
  const fixture = dedicatedFirstDeployFixture();
  const pinned = "registry.example.test/runtime@sha256:" + "a".repeat(64);
  const reloaded = new KubernetesComputeDriver(
    {
      ...fixture.driver.options,
      images: { gateway: pinned, agent: pinned, requireImmutableDigest: true },
    },
    { nodeEnrollment: fixture.driver.nodeEnrollment },
  );
  reloaded.apiClients = Promise.resolve(fixture.clients);
  for (const operation of ["prepareRevision", "activateRevision"]) {
    await assert.rejects(
      reloaded[operation](fixture.revision, authContext(fixture.revision)),
      /saved runtime images.*digest.*new Agent revision/i,
    );
    assert.equal(fixture.templates.length, 0);
  }
});

test("admitted workspace initialization retains the Gateway image after defaults change", async () => {
  const fixture = workspaceSetupFixture(false);
  fixture.state.ready = true;
  assert.equal(
    (await fixture.driver.prepareRevision(fixture.revision, fixture.context)).ready,
    true,
  );
  // Finish the initial node binding before comparing an established runtime.
  assert.equal(
    (await fixture.driver.prepareRevision(fixture.revision, fixture.context)).ready,
    true,
  );
  const templates = () =>
    [...fixture.objects.values()]
      .filter((object) => object.kind === "Deployment")
      .map((object) => object.spec.template);
  const before = structuredClone(templates());
  assert.ok(
    before.some((template) =>
      template.spec.initContainers?.some((container) => container.name === "initialize-workspace"),
    ),
  );
  const reloaded = new KubernetesComputeDriver(
    {
      ...fixture.driver.options,
      images: {
        ...fixture.driver.options.images,
        gateway: "openclaw-enterprise/gateway-fixture:candidate",
        agent: "openclaw-enterprise/agent-fixture:candidate",
      },
    },
    { nodeEnrollment: fixture.driver.nodeEnrollment },
  );
  reloaded.apiClients = fixture.driver.apiClients;
  assert.equal((await reloaded.prepareRevision(fixture.revision, fixture.context)).ready, true);
  assert.deepEqual(templates(), before);
});

test("prepared direct-Secret workloads retain their provider across default changes during activation", async () => {
  for (const harness of ["openclaw", "codex"]) {
    const fixture = dedicatedFirstDeployFixture({
      modelEndpoint: "https://models.example.test/v1",
      revision:
        harness === "openclaw"
          ? {
              harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
              configuration: createHarnessConfiguration("openclaw", "gpt-5"),
              plugins: undefined,
            }
          : {},
    });
    // Prepare the real manifests and Secret projections before simulating an operator reload.
    await fixture.prepare();
    fixture.markReady(fixture.gatewayName);
    await fixture.prepare();
    if (harness === "codex") {
      fixture.markReady(fixture.agentName);
      fixture.state.connected = true;
    }
    assert.equal((await fixture.prepare()).ready, true);
    const renderedData = () =>
      [...fixture.objects.values()]
        .filter((object) => object.kind === "ConfigMap" || object.kind === "Secret")
        .map((object) => [object.metadata.name, object.data]);
    const before = structuredClone(renderedData());
    for (const replacement of [
      { protocol: "openai-responses", baseUrl: "https://other.example.test/v1" },
      undefined,
    ]) {
      const { modelProvider: _previous, ...runtime } = fixture.driver.options.runtime;
      const reloaded = new KubernetesComputeDriver(
        {
          ...fixture.driver.options,
          runtime: {
            ...runtime,
            ...(replacement === undefined ? {} : { modelProvider: replacement }),
          },
        },
        { nodeEnrollment: fixture.driver.nodeEnrollment },
      );
      reloaded.apiClients = Promise.resolve(fixture.clients);
      await reloaded.activateRevision(fixture.revision, authContext(fixture.revision));
      assert.deepEqual(
        renderedData(),
        before,
        "saved provider configuration and credentials remain unchanged",
      );
    }
  }
});

test("custom Codex endpoints compile explicit providers without changing the admitted model IDs", () =>
  checkExplicitCodexProviderProjection(dedicatedFirstDeployFixture));

test("custom Codex standalone search is opt-in and preserves provider identity and session policy", () =>
  checkStandaloneSearchOptIn(dedicatedFirstDeployFixture));

test("custom endpoint search declarations do not change Codex account-login providers", () =>
  checkAccountLoginProviderIsolation(dedicatedFirstDeployFixture));

test(
  "shared provider rejects removed Codex options and malformed declarations",
  rejectRemovedModelProviderOptions,
);

test("dedicated OpenClaw delivers managed releases and selected MCP tools without a Sandbox provider file", async () => {
  await checkManagedReleaseDelivery(dedicatedFirstDeployFixture);
});

test("dedicated Codex stages MCP-only and mixed imports in its provider runtime files", async () => {
  await checkCodexImportedDelivery(dedicatedFirstDeployFixture);
});

test("dedicated Codex installs imported plugins in the Harness independently of hosted plugins", async () => {
  await checkCodexImportedSkills(dedicatedFirstDeployFixture);
});

test(
  "the dedicated Gateway exposes reviewed MCP tools subject to its admitted allowlist",
  enforceDedicatedGatewayToolAllowlist,
);

// Dedicated native OpenClaw always stages its model through the Sandbox and Proxy.
// The controlled Sandbox reports startup diagnostics only after the Harness launches.
function nativeFirstDeployFixture({ sandboxDriver: provider, revision, ...options }) {
  let launched = false;
  const sandboxDriver = {
    ...managedSandbox(() => {}),
    ...provider,
    async provisionStagedHarness(input) {
      await provider.provisionHarness(input);
      return {
        namespaceId: input.revision.namespaceId,
        agentId: input.revision.agentId,
        revisionId: input.revision.id,
        sandboxId: "native-fixture",
      };
    },
    async prepareStagedHarness() {},
    async activateStagedHarness() {
      launched = true;
    },
    async harnessStatus(context) {
      if (!launched || !fixture.state.providerPod) {
        return { state: "starting" };
      }
      return provider.harnessStatus?.(context) ?? { state: "serving" };
    },
  };
  const staged = stagedManagedRelease(sandboxDriver);
  const fixture = dedicatedFirstDeployFixture({
    ...options,
    sandboxDriver,
    credentialDeliveryRegistration: staged.credentialDeliveryRegistration,
    context: staged.context,
    revision: { ...revision, ...staged.revision },
  });
  return {
    ...fixture,
    async launch() {
      assert.equal((await fixture.prepare()).preparedForCredentialActivation, true);
      await assert.rejects(
        fixture.driver.activateRevision(fixture.revision, fixture.context),
        ActivationPendingError,
      );
    },
  };
}

test("provider-owned Harness preparation waits to renew expired setup until its Gateway is ready", async (t) => {
  const provisions = [];
  const sandboxDriver = {
    ...nativeSandboxIdentity(),
    async workspaceNodePeerLabels() {
      return undefined;
    },
    async provisionHarness(context) {
      provisions.push(context);
      return nativeHarnessResource(context);
    },
  };
  const { driver, revision, namespace, state, gatewayName, prepare, markReady, read, save } =
    nativeFirstDeployFixture({
      sandboxDriver,
      revision: nativeSandboxRevision(sandboxDriver.id),
    });
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 0);

  // An earlier pass issued setup, but the Gateway has not recovered before it expires.
  // These are transport fixtures; the real Compute driver decides when to call the provider.
  const nodeName = driver.workspaceNodeName(revision);
  const manifest = driver.manifest(
    "v1",
    "Secret",
    nodeName,
    driver.workspaceNodeOwnership(revision),
    { name: namespace, plane: "execution" },
  );
  const expired = {
    ...manifest,
    type: "Opaque",
    metadata: { ...manifest.metadata, uid: "node-uid", resourceVersion: "1" },
    data: Object.fromEntries(
      Object.entries({
        setupId: "setup-0",
        setupCode: "expired-setup-code",
        expiresAtMs: String(Date.now() - 60_000),
      }).map(([key, value]) => [key, Buffer.from(value).toString("base64")]),
    ),
  };
  save(expired);
  state.enrollmentAvailable = false;
  const waiting = await prepare();
  assert.equal(waiting.ready, false);
  assert.equal(waiting.runtimeFailure, undefined);
  assert.equal(provisions.length, 0, "expired unpaired setup must not reach the provider");
  assert.equal(state.setupCalls, 0);
  assert.deepEqual(state.observeWaits, []);
  assert.deepEqual(read("Secret", nodeName), expired);

  // Once the Gateway can answer, observe the old setup and replace only the unredeemed one.
  state.enrollmentAvailable = true;
  markReady(gatewayName);
  assert.equal((await prepare()).ready, false, "provider workload readiness is still pending");
  assert.equal(state.setupCalls, 1);
  assert.deepEqual(state.observeWaits, [0]);
  assert.equal(provisions.length, 1);
  const setupVariable = provisions[0].requirements.environment.find(
    ({ name }) => name === "OPENCLAW_NODE_SETUP_CODE",
  );
  assert.deepEqual(setupVariable.valueFrom, { secretKeyRef: { name: nodeName, key: "setupCode" } });
  const renewed = read("Secret", nodeName);
  assert.equal(Buffer.from(renewed.data.setupId, "base64").toString("utf8"), "setup-1");
  assert.equal(Buffer.from(renewed.data.setupCode, "base64").toString("utf8"), "setup-code");

  for (const [label, deviceId] of [
    ["invalid device encoding", "%%%"],
    ["invalid device identifier", Buffer.from("bad/id").toString("base64")],
  ]) {
    await t.test(label, async () => {
      // A corrupt receipt is not an absent device. Neither mint replacement setup nor
      // forward the retained expired setup to the provider under that identity.
      const malformed = structuredClone(expired);
      malformed.data.deviceId = deviceId;
      save(malformed);
      const setupCalls = state.setupCalls;
      const observeWaits = [...state.observeWaits];
      const provisionCalls = provisions.length;
      await assert.rejects(prepare(), /workspace node device ID is invalid/i);
      assert.deepEqual(read("Secret", nodeName), malformed);
      assert.equal(state.setupCalls, setupCalls);
      assert.deepEqual(state.observeWaits, observeWaits);
      assert.equal(provisions.length, provisionCalls);
    });
  }
});

test("native OpenClaw preparation and activation use only outbound Sandbox enrollment", async () => {
  const provisions = [];
  const sandboxDriver = {
    ...recordingNativeSandbox(provisions),
    async withdrawHarnessExposure(context) {
      withdrawals.push(context);
      if (withdrawalFailure !== undefined) {
        throw withdrawalFailure;
      }
    },
  };
  const withdrawals = [];
  let withdrawalFailure;
  const nativeConfiguration = createHarnessConfiguration("openclaw", "team/model");
  nativeConfiguration.models.providers.openai.baseUrl = "https://api.openai.com/v1";
  nativeConfiguration.models.providers.openai.models[0].baseUrl = "https://api.openai.com:443/v1/";
  nativeConfiguration.models.providers.openai.api = "openai-responses";
  const [selectedEntry] = nativeConfiguration.models.providers.openai.models;
  // The primary row names its own API; the worker and the startup probe use it, not the
  // provider's.
  selectedEntry.api = "openai-responses";
  // OpenClaw also names a catalog entry by the full reference; the worker and the startup probe
  // get the split model ID (finding 2903).
  selectedEntry.id = "openai/team/model";
  // Model metadata may sit on the provider, with provider request options the worker never gets.
  const alternateCost = selectedEntry.cost;
  delete selectedEntry.cost;
  for (const setting of ["contextWindow", "maxTokens"]) {
    nativeConfiguration.models.providers.openai[setting] = selectedEntry[setting];
    delete selectedEntry[setting];
  }
  nativeConfiguration.models.providers.openai.request = { allowPrivateNetwork: true };
  // The worker gets every selected model; the startup probe checks only the primary.
  nativeConfiguration.agents.defaults.model = {
    primary: "openai/team/model",
    fallbacks: ["openai/team/fallback"],
  };
  // The fallback row comes first in the catalog, with its own endpoint and the provider's API;
  // it reaches only the worker. An unselected entry for another endpoint reaches neither the
  // worker nor the startup probe.
  const fallbackEntry = {
    ...selectedEntry,
    id: "team/fallback",
    name: "team/fallback",
    baseUrl: "https://api.openai.com/v1",
  };
  delete fallbackEntry.api;
  nativeConfiguration.models.providers.openai.models.unshift(fallbackEntry);
  // A session choice reaches the worker alongside the fallback. A policy without a
  // catalog row does not add an invented model or require metadata.
  const alternate = "openai/team/alternate";
  nativeConfiguration.agents.defaults.modelPolicy = {
    allow: ["openai/team/model", "openai/team/fallback", alternate, "openai/hint"],
  };
  nativeConfiguration.agents.defaults.models[alternate] = { agentRuntime: { id: "openclaw" } };
  nativeConfiguration.agents.defaults.models["openai/hint"] = { agentRuntime: { id: "openclaw" } };
  nativeConfiguration.models.providers.openai.models.push({
    ...fallbackEntry,
    id: "team/alternate",
    name: "Alternate",
    cost: alternateCost,
  });
  nativeConfiguration.models.providers.openai.models.push({
    id: "unselected",
    baseUrl: "https://other.example.test/v1",
  });
  const fixture = nativeFirstDeployFixture({
    sandboxDriver,
    revision: {
      harness: { id: "openclaw", version: "1.0.0", mode: "dedicated" },
      sandboxDriverId: sandboxDriver.id,
      configuration: admitLoggingConfiguration(nativeConfiguration, "info"),
      plugins: undefined,
    },
  });
  const {
    driver,
    revision,
    state,
    namespace,
    gatewayName,
    markReady,
    prepare,
    read,
    objects,
    key,
    save,
    clients,
  } = fixture;
  const suffix = digest(revision.agentId);
  const predecessor = new KubernetesComputeDriver(
    {
      ...driver.options,
      network: {
        ...driver.options.network,
        providerHarness: {
          namespace: "openshell-system",
          podLabels: { app: "openshell-gateway" },
          address: "10.43.0.50",
          port: 8080,
        },
      },
    },
    { sandboxDriver },
  );
  // A switch from Codex inherits its provider grant until native activation
  // pins enrollment to its own supervisor and removes that obsolete grant.
  const stale = predecessor
    .agentNetworkPolicies(
      {
        ...revision,
        harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
        harnessAuth: apiKeyAuth,
        credentialDeployment: undefined,
        credentialSources: [startupSource],
      },
      { name: namespace, plane: "execution" },
    )
    .find(({ resource }) => resource.metadata.name === `allow-gateway-agent-${suffix}`).resource;
  stale.metadata.uid = "predecessor-harness-egress-uid";
  save(stale);
  const deleted = [];
  clients.networking.deleteNamespacedNetworkPolicy = async ({ name, namespace: target, body }) => {
    assert.equal(target, namespace);
    assert.equal(body.preconditions.uid, read("NetworkPolicy", name, target).metadata.uid);
    deleted.push(name);
    objects.delete(key("NetworkPolicy", name, target));
  };
  assert.equal(driver.options.network.providerHarness, undefined);
  assert.equal((await prepare()).ready, false);
  markReady(gatewayName);
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 1);
  // A replacement reconnects with the Agent's native identity, never its Codex predecessor's.
  const nodeName = `workspace-node-${suffix}-${digest("harness:openclaw")}`;
  const { retainedDirectories, environment } = provisions[0].requirements;
  assert.deepEqual(
    retainedDirectories.filter(({ purpose }) => purpose === "node-state"),
    [
      {
        purpose: "node-state",
        name: nodeName,
        path: "/home/node/.openclaw-node",
        environment: "OPENCLAW_NODE_STATE_DIR",
      },
    ],
  );
  assert.deepEqual(environment.find(({ name }) => name === "OPENCLAW_NODE_SETUP_CODE")?.valueFrom, {
    secretKeyRef: { name: nodeName, key: "setupCode" },
  });
  const nativeConfig = JSON.parse(
    environment.find(({ name }) => name === "OPENCLAW_NATIVE_INFERENCE_CONFIG").value,
  );
  assert.equal(nativeConfig.models.providers.openai.baseUrl, "https://api.openai.com/v1");
  assert.deepEqual(nativeConfig.models.providers.openai.apiKey, {
    source: "env",
    provider: "model",
    id: "OPENAI_API_KEY",
  });
  // The worker gets the selected rows in selection order, each with its own endpoint and API.
  assert.deepEqual(
    nativeConfig.models.providers.openai.models.map(({ id, api, baseUrl }) => [id, api, baseUrl]),
    [
      ["team/model", "openai-responses", "https://api.openai.com/v1"],
      ["team/fallback", "openai-responses", "https://api.openai.com/v1"],
      ["team/alternate", "openai-responses", "https://api.openai.com/v1"],
    ],
  );
  // The startup probe gets only the primary model's entry (OpenClaw merges entries whose ids
  // match after trimming; findings 2882, 2883), as the worker gets it: the split model ID, and
  // the checked endpoint as the provider default. OpenClaw refuses to probe a known model under
  // the authored prefix when its endpoint differs from the provider's (finding 2903), and the
  // unchecked provider baseUrl never reaches the probe. The row carries no baseUrl of its own:
  // the runtime's upfront credential check skips rows that do (finding 2904).
  const probeConfig = JSON.parse(
    environment.find(({ name }) => name === "OPENCLAW_HARNESS_PROBE_CONFIG").value,
  );
  const { baseUrl: workerEndpoint, ...workerPrimary } =
    nativeConfig.models.providers.openai.models[0];
  assert.equal(workerEndpoint, "https://api.openai.com/v1");
  assert.deepEqual(
    [workerPrimary.contextWindow, workerPrimary.maxTokens],
    [128000, 8192],
    "the worker gets the provider's model metadata on the row",
  );
  // The worker and probe leave missing prices to OpenClaw, but keep explicit overrides.
  assert.equal(workerPrimary.cost, undefined);
  assert.deepEqual(nativeConfig.models.providers.openai.models[2].cost, alternateCost);
  // No other authored provider setting reaches the probe: OpenClaw refuses provider-level model
  // metadata there (finding 2905), and any provider key besides baseUrl, api, models and request
  // turns off the runtime's upfront credential check (finding 2907). The provider API is the
  // row's, which that check also compares.
  assert.deepEqual(probeConfig.models, {
    providers: {
      openai: { baseUrl: workerEndpoint, api: workerPrimary.api, models: [workerPrimary] },
    },
  });
  // The provider's observed Pod readiness and enrolled node are independent of provisioning.
  await fixture.launch();
  const podPending = await prepare();
  assert.equal(podPending.ready, false);
  assert.equal(podPending.pendingReason, "CREDENTIAL_ACTIVATION_PENDING");
  state.providerPod = readyNativeHarnessPod(namespace, provisions[0].requirements.labels);
  // A Ready Pod whose node has not connected names that wait (finding 1629): the
  // deployment reads WORKSPACE_NODE_PENDING instead of a bare REVISION_INCOMPLETE,
  // but only while the Gateway is ready too ("Workloads are ready").
  const gatewayDeployment = read("Deployment", gatewayName);
  const gatewayStatus = gatewayDeployment.status;
  delete gatewayDeployment.status;
  save(gatewayDeployment);
  const gatewayPending = await prepare();
  assert.equal(gatewayPending.ready, false);
  assert.equal(gatewayPending.pendingReason, undefined);
  gatewayDeployment.status = gatewayStatus;
  save(gatewayDeployment);
  const nodePending = await prepare();
  assert.equal(nodePending.ready, false);
  assert.equal(nodePending.pendingReason, "WORKSPACE_NODE_PENDING");
  // Finding 1657: the provider is told the node has not enrolled, and no exposure is withdrawn
  // before it has.
  assert.ok(provisions.every(({ workspaceNodeEnrolled }) => workspaceNodeEnrolled === false));
  assert.deepEqual(withdrawals, []);
  // A setup receipt alone cannot confirm credentials for the disconnected device.
  // Keep its diagnostics exposed until a token-authenticated connection is observed.
  state.redeemedDeviceId = "node-1";
  assert.equal((await prepare()).pendingReason, "WORKSPACE_NODE_PENDING");
  assert.equal(withdrawals.length, 0, "a disconnected receipt must keep diagnostics available");
  const nodeSecret = read("Secret", nodeName);
  assert.equal(
    Buffer.from(nodeSecret.data.setupReceiptDeviceId, "base64").toString("utf8"),
    "node-1",
  );
  assert.equal(nodeSecret.data.deviceId, undefined);
  assert.equal(nodeSecret.data.enrolledRevisionId, undefined);
  // A deletion the provider does not confirm keeps its class and the pass fails;
  // the provider completes the withdrawal on its next adoption.
  state.connected = true;
  withdrawalFailure = new Error("OpenShell DeleteService did not confirm deletion.");
  await assert.rejects(prepare(), /did not confirm deletion/);
  assert.equal(withdrawals.length, 1);
  assert.equal(withdrawals[0].revision, revision);
  assert.equal(withdrawals[0].workspaceNodeEnrolled, true);
  assert.deepEqual(withdrawals[0].requirements.labels, provisions[0].requirements.labels);
  assert.equal(provisions.at(-1).workspaceNodeEnrolled, false);
  // Retry withdrawal on the admitted target. Readiness still waits for its Gateway.
  withdrawalFailure = undefined;
  assert.equal((await prepare()).ready, false);
  const confirmedNodeSecret = read("Secret", nodeName);
  assert.equal(confirmedNodeSecret.data.setupReceiptDeviceId, undefined);
  assert.equal(Buffer.from(confirmedNodeSecret.data.deviceId, "base64").toString("utf8"), "node-1");
  assert.equal(
    Buffer.from(confirmedNodeSecret.data.enrolledRevisionId, "base64").toString("utf8"),
    revision.id,
  );
  assert.equal(provisions.length, 1, "the admitted Sandbox target is reused");
  assert.equal(withdrawals.length, 2, "the failed exposure withdrawal must be retried");
  assert.deepEqual(read("NetworkPolicy", stale.metadata.name), stale);
  assert.deepEqual(deleted, []);
  await assert.rejects(driver.activateRevision(revision, fixture.context), ActivationPendingError);
  markReady(gatewayName);
  assert.equal((await prepare()).ready, true);
  await driver.activateRevision(revision, fixture.context);

  assert.deepEqual(deleted, [stale.metadata.name]);
  assert.equal(objects.has(key("NetworkPolicy", `allow-gateway-agent-${suffix}`)), false);
  assert.equal(objects.has(key("NetworkPolicy", `allow-agent-runtime-${suffix}`)), false);
  assert.equal(objects.has(key("NetworkPolicy", `allow-agent-auth-${suffix}`)), false);
  assert.equal(objects.has(key("NetworkPolicy", `allow-workspace-node-gateway-${suffix}`)), false);
  const inbound = read("NetworkPolicy", `allow-gateway-workspace-node-${suffix}`);
  assert.deepEqual(inbound.spec.ingress, [
    {
      from: [
        {
          namespaceSelector: {
            matchLabels: { "kubernetes.io/metadata.name": namespace },
          },
          podSelector: { matchLabels: supervisorPeerLabels(revision.id) },
        },
      ],
      ports: [{ protocol: "TCP", port: 8080 }],
    },
  ]);
  const gateway = read("Deployment", gatewayName).spec.template.spec.containers[0];
  assert.equal(
    gateway.env.some(({ name }) =>
      ["APP_SERVER_URL", "APP_SERVER_TOKEN", "OPENAI_API_KEY"].includes(name),
    ),
    false,
  );
  const harness = read("Service", `agent-${suffix}`);
  assert.equal(harness.spec.selector["app.kubernetes.io/name"], `agent-${suffix}-inactive`);
});

test("native Sandbox enrollment waits for the bound Gateway before reporting readiness", async () => {
  const provisions = [];
  const sandboxDriver = {
    ...nativeSandboxIdentity(),
    async workspaceNodePeerLabels({ revision }) {
      return provisions.length > 0 ? supervisorPeerLabels(revision.id) : undefined;
    },
    async provisionHarness(context) {
      provisions.push(context);
      return nativeHarnessResource(context);
    },
  };
  const fixture = nativeFirstDeployFixture({
    sandboxDriver,
    revision: nativeSandboxRevision(sandboxDriver.id),
  });
  const { state, namespace, gatewayName, markReady, prepare, read } = fixture;
  assert.equal((await prepare()).ready, false);
  markReady(gatewayName);
  assert.equal((await prepare()).ready, false);
  await fixture.launch();
  state.providerPod = readyNativeHarnessPod(namespace, provisions.at(-1).requirements.labels);
  assert.equal((await prepare()).pendingReason, "WORKSPACE_NODE_PENDING");
  // The node enrolls after this pass rendered its initial Gateway. Pod readiness alone must
  // not publish that unbound Gateway as a usable native Agent.
  state.connected = true;
  assert.equal(
    (await prepare()).ready,
    false,
    "first enrollment must wait for the Gateway's native worker binding",
  );
  assert.equal((await prepare()).ready, false);
  const gateway = read("Deployment", gatewayName).spec.template.spec.containers[0];
  assert.equal(
    gateway.env.find(({ name }) => name === "OPENCLAW_WORKSPACE_NODE_ID")?.value,
    "node-1",
  );
  markReady(gatewayName);
  assert.equal((await prepare()).ready, true);
});

// Finding 1642: a native worker under a Sandbox provider holds a failed model check and never
// connects its node. Compute hands the provider the bearer-passthrough exposure (APP_SERVER_PORT
// with the APP_TOKEN_SHA verifier, never the token) and, while the node is pending, reads the
// held failure through the provider to fail the revision with its code.
test("Kubernetes native Sandbox provisioning fails a revision on the worker's held model-check failure", async () => {
  const heldFailure = {
    component: "agent",
    check: "model-probe",
    checkedAt: "2026-10-17T08:30:00.000Z",
    code: "AUTHENTICATION_FAILED",
  };
  const provisions = [];
  const observations = [];
  const withdrawals = [];
  let answer = { state: "serving" };
  let withdrawalFailure;
  const sandboxDriver = {
    ...recordingNativeSandbox(provisions),
    async harnessStatus(context) {
      observations.push(context);
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
    async withdrawHarnessExposure(context) {
      withdrawals.push(context);
      if (withdrawalFailure !== undefined) {
        throw withdrawalFailure;
      }
    },
  };
  const { revision, state, namespace, gatewayName, markReady, prepare, launch } =
    nativeFirstDeployFixture({
      sandboxDriver,
      revision: nativeSandboxRevision(sandboxDriver.id, "info"),
    });
  assert.equal((await prepare()).ready, false);
  markReady(gatewayName);
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 1);
  const environment = provisions[0].requirements.environment;
  const named = (name) => environment.filter((entry) => entry.name === name);
  assert.deepEqual(named("APP_SERVER_PORT"), [{ name: "APP_SERVER_PORT", value: "18790" }]);
  assert.equal(named("APP_TOKEN_SHA").length, 1);
  assert.match(named("APP_TOKEN_SHA")[0].value, /^[a-f0-9]{64}$/);
  assert.deepEqual(named("APP_SERVER_TOKEN"), [], "the provider never receives the raw token");
  await launch();
  assert.equal((await prepare()).pendingReason, "CREDENTIAL_ACTIVATION_PENDING");
  assert.deepEqual(observations, []);
  state.providerPod = readyNativeHarnessPod(namespace, provisions[0].requirements.labels);
  // A serving worker still waits for its node; the read carries the transport
  // token the worker's verifier hashes.
  const nodePending = await prepare();
  assert.equal(nodePending.ready, false);
  assert.equal(nodePending.pendingReason, "WORKSPACE_NODE_PENDING");
  assert.equal(nodePending.runtimeFailure, undefined);
  assert.ok(observations.length > 0);
  assert.equal(observations[0].revision, revision);
  assert.equal(
    createHash("sha256").update(observations[0].transportToken, "utf8").digest("hex"),
    named("APP_TOKEN_SHA")[0].value,
  );
  assert.deepEqual(observations[0].requirements.labels, provisions[0].requirements.labels);
  // The held failure fails the revision with its code; a provider cause is dropped, since
  // only MODEL_PROBE_FAILED keeps one.
  answer = {
    state: "failed",
    runtimeFailure: { ...heldFailure, cause: { kind: "PROVIDER_TEXT", detail: "key sk-123" } },
  };
  const held = await prepare();
  assert.equal(held.ready, false);
  assert.equal(held.pendingReason, undefined);
  assert.deepEqual(held.runtimeFailure, heldFailure);
  // Malformed or missing evidence is as invalid as for a Compute-owned status port.
  for (const runtimeFailure of [
    undefined,
    "AUTHENTICATION_FAILED",
    { ...heldFailure, code: "not a code" },
    { ...heldFailure, checkedAt: "yesterday" },
  ]) {
    answer = { state: "failed", runtimeFailure };
    await assert.rejects(prepare(), /Runtime failure status returned invalid data/);
  }
  // OpenShell treats an unavailable observation as transient. Compute can retry
  // credential activation while it waits for the staged Harness to answer.
  answer = new TransientDependencyError("sandbox_gateway", "timeout", "timed out");
  assert.equal((await prepare()).pendingReason, "CREDENTIAL_ACTIVATION_PENDING");
  const refusal = new Error("OpenShell refused the observation: PERMISSION_DENIED");
  answer = refusal;
  await assert.rejects(prepare(), (error) => error === refusal);
  // Every read so far told the provider the node had not enrolled.
  assert.ok(observations.every(({ workspaceNodeEnrolled }) => workspaceNodeEnrolled === false));
  assert.ok(provisions.every(({ workspaceNodeEnrolled }) => workspaceNodeEnrolled === false));
  assert.deepEqual(withdrawals, []);
  // Once the node has connected the worker is past its checks: nothing more is read, and the
  // exposure the reads used is withdrawn before the revision is ready (finding 1657). A
  // withdrawal the provider cannot confirm keeps the revision unready.
  answer = { state: "serving" };
  state.connected = true;
  observations.length = 0;
  // A provider that does not answer the withdrawal is as transient as one that does not
  // answer the read, and keeps the revision unready.
  const unansweredWithdrawal = new DependencyUnavailableError(
    "OpenShell DeleteService failed with gRPC status 14.",
  );
  withdrawalFailure = unansweredWithdrawal;
  await assert.rejects(prepare(), (error) => {
    assert.ok(error instanceof TransientDependencyError, String(error));
    assert.equal(error.code, "SANDBOX_GATEWAY_UNAVAILABLE");
    assert.equal(error.cause, unansweredWithdrawal);
    return true;
  });
  assert.equal(withdrawals.length, 1);
  assert.equal(withdrawals[0].workspaceNodeEnrolled, true);
  assert.ok(observations.every(({ workspaceNodeEnrolled }) => !workspaceNodeEnrolled));
  observations.length = 0;
  // A later pass retries withdrawal against the retained Sandbox after enrollment.
  withdrawalFailure = undefined;
  assert.equal((await prepare()).ready, false);
  markReady(gatewayName);
  assert.equal((await prepare()).ready, true);
  assert.equal(provisions.length, 1, "the admitted Sandbox target is reused");
  assert.ok(withdrawals.length > 1);
  assert.deepEqual(observations, []);
  // An enrolled node that is reconnecting is waited for, not read: the exposure is gone, and
  // the worker is past the checks the read was for.
  state.connected = false;
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 1, "the admitted Sandbox target is reused");
  assert.deepEqual(observations, []);
});

// Finding 1708: a provider-owned Harness's private workspace setup that refuses the workspace
// (the setup runner's exit status 2) refuses every retry the same way, so Compute reports the
// held WORKSPACE_SETUP_REFUSED failure its own init container reports, and the deployment fails
// at once instead of spending its retries.
test("Kubernetes Sandbox provisioning fails a revision at once when the provider's workspace setup refuses", async () => {
  const provisions = [];
  let failure = new SandboxWorkspaceSetupRefusedError(
    "OpenShell workspace initialization refused.",
  );
  const sandboxDriver = refusingNativeSandbox(provisions, () => failure);
  const { gatewayName, markReady, prepare } = nativeFirstDeployFixture({
    sandboxDriver,
    revision: nativeSandboxRevision(sandboxDriver.id, "info"),
  });
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 0);
  markReady(gatewayName);
  const before = Date.now();
  const refused = await prepare();
  assert.equal(provisions.length, 1);
  assert.equal(refused.ready, false);
  assert.equal(refused.pendingReason, undefined);
  const { checkedAt, ...evidence } = refused.runtimeFailure;
  assert.deepEqual(evidence, {
    component: "agent",
    check: "workspace-setup",
    code: "WORKSPACE_SETUP_REFUSED",
  });
  assert.ok(Date.parse(checkedAt) >= before - 1000, checkedAt);
  // Any other provisioning failure, a setup that may pass on a retry included, keeps its path.
  failure = new Error("OpenShell workspace initialization failed.");
  await assert.rejects(prepare(), /OpenShell workspace initialization failed/);
  assert.equal(provisions.length, 2);
  // Finding 2040: a gateway that does not answer reaches the worker as the same error, which
  // waits for the gateway instead of spending the attempt budget.
  failure = new SandboxGatewayUnavailableError(
    "OpenShell CreateSandbox failed with gRPC status 14.",
  );
  await assert.rejects(prepare(), (error) => error === failure);
  assert.equal(provisions.length, 3);
});

// A full Namespace Pod quota refused the Sandbox Driver's temporary workspace preparation Pod.
// The revision waits with the reason Compute gives its own refused Pods, which the worker
// renders as fixed text, instead of failing after configuration retries. Each later pass calls
// the Driver again, so a freed Pod resumes the deployment.
test("Kubernetes Sandbox provisioning keeps a revision pending when preparation Pods hit a full quota", async () => {
  const provisions = [];
  const sandboxDriver = refusingNativeSandbox(
    provisions,
    () => new SandboxPodQuotaExceededError("The Namespace Pod quota is full."),
  );
  const { gatewayName, markReady, prepare } = nativeFirstDeployFixture({
    sandboxDriver,
    revision: nativeSandboxRevision(sandboxDriver.id, "info"),
  });
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 0);
  markReady(gatewayName);
  const pending = await prepare();
  assert.equal(provisions.length, 1);
  assert.equal(pending.ready, false);
  assert.equal(pending.pendingReason, "NAMESPACE_POD_QUOTA_EXCEEDED");
  assert.equal(pending.runtimeFailure, undefined);
  const retried = await prepare();
  assert.equal(retried.ready, false);
  assert.equal(retried.pendingReason, "NAMESPACE_POD_QUOTA_EXCEEDED");
  assert.equal(retried.runtimeFailure, undefined);
  assert.equal(provisions.length, 2);
});

// Finding 1671: the node Secret is the Agent's, so a redeploy found a recorded device from its
// first pass, counted as enrolled, never read the provider's held failure, and created its
// exposure only to delete it at once; a redeploy holding a failed model check waited for the
// deadline. Enrollment is per revision: the Secret names the revision whose node readiness saw
// paired or connected, and a replacement counts as enrolled only once its own node connects.
test("Kubernetes native Sandbox redeploy reads the held failure before its own node enrolls", async () => {
  const heldFailure = {
    component: "agent",
    check: "model-probe",
    checkedAt: "2026-10-17T12:30:00.000Z",
    code: "AUTHENTICATION_FAILED",
  };
  const provisions = [];
  const observations = [];
  const withdrawals = [];
  let answer = { state: "serving" };
  const sandboxDriver = {
    ...recordingNativeSandbox(provisions),
    async harnessStatus(context) {
      observations.push(context);
      return answer;
    },
    async withdrawHarnessExposure(context) {
      withdrawals.push(context);
    },
  };
  const nativeRevision = nativeSandboxRevision(sandboxDriver.id, "info");
  const encode = (value) => Buffer.from(value, "utf8").toString("base64");
  const decode = (value) => Buffer.from(value ?? "", "base64").toString("utf8");
  // The predecessor enrolled the Agent's device under its own revision.
  const seedNodeSecret = (fixture, data) => {
    const nodeName = fixture.driver.workspaceNodeName(fixture.revision);
    const manifest = fixture.driver.manifest(
      "v1",
      "Secret",
      nodeName,
      fixture.driver.workspaceNodeOwnership(fixture.revision),
      { name: fixture.namespace, plane: "execution" },
    );
    fixture.save({
      ...manifest,
      type: "Opaque",
      metadata: { ...manifest.metadata, uid: "node-uid", resourceVersion: "1" },
      data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, encode(value)])),
    });
    return fixture.key("Secret", nodeName);
  };
  const redeploy = nativeFirstDeployFixture({ sandboxDriver, revision: nativeRevision });
  const nodeSecretKey = seedNodeSecret(redeploy, {
    deviceId: "node-1",
    enrolledRevisionId: "rev_predecessor",
    setupId: "setup-0",
    expiresAtMs: String(Date.now() + 60_000),
  });
  const { revision, state, namespace, gatewayName, markReady, prepare, objects } = redeploy;
  // The Agent's node setup is in place, so the provider is provisioned from the first pass.
  assert.equal((await prepare()).ready, false);
  markReady(gatewayName);
  assert.equal((await prepare()).ready, false);
  assert.equal(provisions.length, 1);
  // The predecessor's enrollment is not this revision's: the provider is told so, so the
  // Sandbox carries the exposure Compute's read needs, and nothing is withdrawn yet.
  assert.ok(provisions.every(({ workspaceNodeEnrolled }) => workspaceNodeEnrolled === false));
  assert.deepEqual(withdrawals, []);
  assert.equal(state.setupCalls, 0, "the Agent's device needs no new setup");
  await redeploy.launch();
  state.providerPod = readyNativeHarnessPod(namespace, provisions[0].requirements.labels);
  const nodePending = await prepare();
  assert.equal(nodePending.ready, false);
  assert.equal(nodePending.pendingReason, "WORKSPACE_NODE_PENDING");
  assert.ok(observations.length > 0);
  assert.equal(observations[0].workspaceNodeEnrolled, false);
  // The redeploy's held failure fails it with its code instead of waiting for the deadline.
  answer = { state: "failed", runtimeFailure: heldFailure };
  const held = await prepare();
  assert.equal(held.ready, false);
  assert.deepEqual(held.runtimeFailure, heldFailure);
  assert.deepEqual(withdrawals, []);
  assert.equal(decode(objects.get(nodeSecretKey).data.enrolledRevisionId), "rev_predecessor");
  // Once this revision enrolls its node, withdraw exposure before reporting readiness.
  observations.length = 0;
  answer = { state: "serving" };
  state.connected = true;
  assert.equal((await prepare()).ready, true);
  assert.equal(decode(objects.get(nodeSecretKey).data.enrolledRevisionId), revision.id);
  assert.equal(decode(objects.get(nodeSecretKey).data.deviceId), "node-1");
  assert.equal(withdrawals.length, 1);
  assert.equal(withdrawals[0].workspaceNodeEnrolled, true);
  assert.ok(observations.every(({ workspaceNodeEnrolled }) => !workspaceNodeEnrolled));
  observations.length = 0;
  assert.equal((await prepare()).ready, true);
  assert.equal(provisions.length, 1, "the admitted Sandbox target is reused");
  assert.deepEqual(observations, []);

  // Recovering a predecessor's expired setup receipt records the device without crediting
  // this revision. Its held startup failure must remain visible until its node connects.
  provisions.length = 0;
  observations.length = 0;
  withdrawals.length = 0;
  const recovered = nativeFirstDeployFixture({ sandboxDriver, revision: nativeRevision });
  const recoveredSecretKey = seedNodeSecret(recovered, {
    setupId: "setup-0",
    setupCode: "expired-setup-code",
    expiresAtMs: String(Date.now() - 60_000),
  });
  recovered.state.redeemedDeviceId = "node-1";
  recovered.state.possessionAvailable = true;
  assert.equal((await recovered.prepare()).ready, false);
  assert.equal(provisions.length, 0);
  recovered.markReady(recovered.gatewayName);
  assert.equal((await recovered.prepare()).ready, false);
  assert.equal(recovered.state.setupCalls, 0, "the redeemed setup needs no replacement");
  assert.deepEqual(recovered.state.observeWaits, [0]);
  assert.equal(decode(recovered.objects.get(recoveredSecretKey).data.deviceId), "node-1");
  assert.equal(recovered.objects.get(recoveredSecretKey).data.enrolledRevisionId, undefined);
  assert.equal(provisions.length, 1);
  assert.equal(provisions[0].workspaceNodeEnrolled, false);
  recovered.state.possessionAvailable = undefined;
  await recovered.launch();
  recovered.state.providerPod = readyNativeHarnessPod(
    recovered.namespace,
    provisions[0].requirements.labels,
  );
  answer = { state: "failed", runtimeFailure: heldFailure };
  const recoveredFailure = await recovered.prepare();
  assert.equal(recoveredFailure.ready, false);
  assert.deepEqual(recoveredFailure.runtimeFailure, heldFailure);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].workspaceNodeEnrolled, false);
  assert.deepEqual(withdrawals, []);
  assert.equal(recovered.objects.get(recoveredSecretKey).data.enrolledRevisionId, undefined);
  answer = { state: "serving" };
  recovered.state.connected = true;
  assert.equal((await recovered.prepare()).ready, false);
  assert.equal(
    decode(recovered.objects.get(recoveredSecretKey).data.enrolledRevisionId),
    recovered.revision.id,
  );
  assert.equal(withdrawals.length, 1);
  assert.equal(withdrawals[0].workspaceNodeEnrolled, true);
  observations.length = 0;
  recovered.markReady(recovered.gatewayName);
  assert.equal((await recovered.prepare()).ready, true);
  assert.equal(provisions.length, 1, "the admitted Sandbox target is reused");
  assert.deepEqual(observations, []);

  for (const { expired, delivery } of [
    { expired: true, delivery: "confirmed" },
    { expired: true, delivery: "uncertain" },
    { expired: false, delivery: "confirmed" },
    { expired: false, delivery: "uncertain" },
  ]) {
    // A Gateway can register a connected node before its credential-bearing
    // hello reaches the client. Neither preparation nor readiness may promote
    // that uncertain receipt into an enrolled device.
    const uncertain = nativeFirstDeployFixture({
      sandboxDriver,
      revision: nativeRevision,
      namespace: "n".repeat(63),
    });
    const uncertainKey = seedNodeSecret(uncertain, {
      setupId: "setup-uncertain",
      setupCode: "uncertain-setup-code",
      expiresAtMs: String(expired ? 1 : Date.now() + 60_000),
    });
    uncertain.state.redeemedDeviceId = "uncertain-node";
    uncertain.state.setupDelivery = delivery;
    uncertain.state.connected = true;
    uncertain.state.possessionAvailable = false;
    assert.equal((await uncertain.prepare()).ready, false);
    uncertain.markReady(uncertain.gatewayName);
    if (!expired) {
      await uncertain.launch();
      uncertain.state.providerPod = readyNativeHarnessPod(
        uncertain.namespace,
        provisions.at(-1).requirements.labels,
      );
    }
    if (expired) {
      await assert.rejects(
        uncertain.prepare(),
        /credential.*(?:unconfirmed|could not be confirmed).*Stop/,
      );
    } else {
      assert.equal((await uncertain.prepare()).ready, false);
    }
    const retained = structuredClone(uncertain.objects.get(uncertainKey));
    assert.equal(decode(retained.data.setupReceiptDeviceId), "uncertain-node");
    assert.equal(retained.data.deviceId, undefined);
    assert.equal(retained.data.enrolledRevisionId, undefined);
    assert.equal(decode(retained.data.setupCode), "uncertain-setup-code");
    assert.equal(uncertain.state.setupCalls, 0);

    // Native status retention can elapse. Its absence must not erase the
    // persisted handoff or silently issue credentials to another device.
    uncertain.state.redeemedDeviceId = undefined;
    uncertain.state.connected = false;
    if (expired) {
      await assert.rejects(
        uncertain.prepare(),
        /credential.*(?:unconfirmed|could not be confirmed)/,
      );
    } else {
      assert.equal((await uncertain.prepare()).ready, false);
    }
    assert.deepEqual(uncertain.objects.get(uncertainKey), retained);
    assert.equal(uncertain.state.setupCalls, 0);
    if (expired && delivery === "uncertain") {
      // Keep recovery actionable even at the longest resource names. The
      // Worker only emits Driver diagnostics that fit its bounded fields.
      const { driver, revision } = uncertain;
      const failure = await uncertain.prepare().catch((error) => error);
      const diagnostic = driver.describePrepareRevisionFailure(failure);
      const nodeName = driver.workspaceNodeName(revision);
      assert.equal(uncertain.namespace.length, 63);
      assert.equal(nodeName.length, 40);
      assert.equal(diagnostic.code, "KUBERNETES_DEPENDENCY_UNAVAILABLE");
      assert.equal(
        diagnostic.message,
        "Node credential unconfirmed. Stop Agent; wait for shutdown. " +
          `Delete only node Secret ${uncertain.namespace}/${nodeName}, then redeploy. ` +
          "Preserve node identity and workspace storage.",
      );
      assert.ok(diagnostic.message.length <= 256);
      assert.deepEqual(uncertain.objects.get(uncertainKey), retained);
    }
    // Later status cannot redirect the stored identity. Token authentication
    // remains bound to the original device after the short-lived receipt is gone.
    uncertain.state.setupDelivery = "confirmed";
    uncertain.state.redeemedDeviceId = "another-node";
    uncertain.state.possessionAvailable = true;
    await uncertain.prepare();
    assert.ok(uncertain.state.possessionDevices.every((id) => id === "uncertain-node"));
    const confirmed = uncertain.objects.get(uncertainKey);
    assert.equal(confirmed.metadata.uid, retained.metadata.uid);
    assert.equal(confirmed.data.setupReceiptDeviceId, undefined);
    assert.equal(decode(confirmed.data.deviceId), "uncertain-node");
    if (expired) {
      assert.equal(confirmed.data.enrolledRevisionId, undefined);
    } else {
      assert.equal(decode(confirmed.data.enrolledRevisionId), uncertain.revision.id);
    }
    assert.equal(uncertain.state.setupCalls, 0);
  }
});

// Findings 1669 and 1672: a revision that gets no preparation pass (already active at an
// upgrade from a controller that kept the exposure, or failed for good with its Sandbox kept
// for diagnosis) has its exposure withdrawn through Compute's own hook, outside a pass, with the
// revision and its provider Workspace only; no Harness requirements are rendered for it.
test("Kubernetes Compute withdraws a native Harness exposure outside a preparation pass", async () => {
  const withdrawals = [];
  let withdrawalFailure;
  const sandboxDriver = {
    ...nativeSandboxIdentity(),
    async provisionHarness() {
      assert.fail("no preparation pass runs here");
    },
    async harnessEndpoint() {
      assert.fail("native OpenClaw has no inbound Harness endpoint");
    },
    async withdrawHarnessExposure(context) {
      withdrawals.push(context);
      if (withdrawalFailure !== undefined) {
        throw withdrawalFailure;
      }
    },
  };
  const { driver, revision, namespace, clients } = nativeFirstDeployFixture({
    sandboxDriver,
    revision: nativeSandboxRevision(sandboxDriver.id, "info"),
  });
  const signal = new AbortController().signal;
  await driver.withdrawHarnessExposure(revision, signal);
  assert.equal(withdrawals.length, 1);
  assert.equal(withdrawals[0].revision, revision);
  assert.equal(withdrawals[0].workspaceNodeEnrolled, true);
  assert.equal(withdrawals[0].namespace.id, tenant.id);
  assert.equal(withdrawals[0].namespace.name, namespace);
  assert.equal(withdrawals[0].requirements, undefined);
  assert.notEqual(withdrawals[0].kubernetes, undefined);
  assert.equal(withdrawals[0].signal.aborted, false);
  // The worker's signal reaches the provider: a stopping worker ends the call.
  const stopping = new AbortController();
  stopping.abort(new Error("stopping"));
  await driver.withdrawHarnessExposure(revision, stopping.signal);
  assert.equal(withdrawals.length, 2);
  assert.equal(withdrawals[1].signal.aborted, true);
  // An unconfirmed withdrawal keeps its class: the worker logs it by code and retries.
  withdrawalFailure = new Error("OpenShell DeleteService did not confirm deletion.");
  await assert.rejects(
    driver.withdrawHarnessExposure(revision, signal),
    (error) => error === withdrawalFailure,
  );
  withdrawalFailure = undefined;
  assert.equal(withdrawals.length, 3);
  // Nothing is asked of the provider for a Codex Harness (its exposure is the Gateway's
  // transport), for a revision without a Sandbox Driver, or for one pinned to another Compute.
  await driver.withdrawHarnessExposure(
    { ...revision, harness: { id: "codex", version: "1.0.0", mode: "dedicated" } },
    signal,
  );
  await driver.withdrawHarnessExposure({ ...revision, sandboxDriverId: undefined }, signal);
  await assert.rejects(
    driver.withdrawHarnessExposure(
      { ...revision, compute: { ...revision.compute, id: "other-compute" } },
      signal,
    ),
    /pinned to another Compute Driver/,
  );
  assert.equal(withdrawals.length, 3);
  // A missing Namespace proves nothing about the exposure (finding 1693): the provider's
  // Workspace outlives it, so the provider is still asked, in the derived placement.
  const readNamespace = clients.core.readNamespace;
  clients.core.readNamespace = async () => {
    throw Object.assign(new Error("Not found"), { statusCode: 404 });
  };
  await driver.withdrawHarnessExposure(revision, signal);
  assert.equal(withdrawals.length, 4);
  assert.equal(withdrawals[3].revision, revision);
  assert.equal(withdrawals[3].namespace.name, namespace);
  assert.equal(withdrawals[3].workspaceNodeEnrolled, true);
  // A Namespace at the derived name that another Namespace owns (none claims this one by label)
  // fails before the provider is asked.
  const listNamespace = clients.core.listNamespace;
  clients.core.listNamespace = async () => ({ items: [] });
  clients.core.readNamespace = async () => ({
    ...driver.manifest("v1", "Namespace", namespace, {
      namespaceId: "ns_00000000-0000-4000-8000-000000000009",
    }),
    status: { phase: "Active" },
  });
  await assert.rejects(
    driver.withdrawHarnessExposure(revision, signal),
    /Refusing an unowned Kubernetes namespace/,
  );
  assert.equal(withdrawals.length, 4);
  clients.core.listNamespace = listNamespace;
  clients.core.readNamespace = readNamespace;
});

test("custom Codex endpoints qualify every non-primary model selection before dropping the source provider", () =>
  checkNonPrimaryModelQualification(dedicatedFirstDeployFixture));

test("dedicated startup initializes Harness plugins before enrolling its workspace node", () =>
  checkStartupPluginInitialization(dedicatedFirstDeployFixture));

// Whole-line comments were about a fifth of the dedicated Harness command, which had
// ~170 bytes left under the budget (finding 2326). Rendered programs drop them, and the
// TypeScript printer, which drops comments too, proves nothing else changed.
test(
  "rendered runtime programs reach node without whole-line comments",
  checkRuntimeProgramComments,
);

test("an upgraded file-delivered node drops its leftover setup code and tolerates a missing Pod", () =>
  checkUpgradeRemovesSetupCode(dedicatedFirstDeployFixture));

test("pending dedicated readiness passes do not reapply unchanged manifests", () =>
  checkPendingManifestRechecks(dedicatedFirstDeployFixture));

test("dedicated preparation rejects a terminating transport-only Harness Secret without replacing it", () =>
  checkTerminatingHarnessSecretAvoidsReplace(dedicatedFirstDeployFixture));

test("a first dedicated deploy pins its workload starts through activation", () =>
  checkFirstDeployWorkloadStarts(dedicatedFirstDeployFixture));

test("activation waits for the Gateway to report the node preparation handed it", () =>
  checkActivationAwaitsPreparedNode(dedicatedFirstDeployFixture));

test("an unacknowledged workspace node binding costs at most one bounded wait across activations", () =>
  checkBoundedAcknowledgementAcrossActivations(dedicatedFirstDeployFixture));

test("Kubernetes Compute confirms repository-free Worker restart disposition only for owned revisions", async () => {
  const { state, driver, revision, objects, prepare, markWorkloadsReady } =
    dedicatedFirstDeployFixture();
  assert.equal(revision.repositoryCredentials, undefined);
  assert.equal((await prepare()).ready, false);
  markWorkloadsReady();
  state.connected = true;
  state.gatewayWorkspaceNodeId = "node-1";
  assert.equal((await prepare()).ready, true);
  await driver.activateRevision(revision, authContext(revision));
  assert.equal(
    await driver.repositoryWorkerRestartDisposition(revision, AbortSignal.timeout(2_000)),
    "not-applicable",
    "the selected Compute recognizes an active revision without repository access",
  );
  assert.equal(
    await driver.repositoryWorkerRestartDisposition(
      { ...revision, compute: { ...revision.compute, id: "another-compute" } },
      AbortSignal.timeout(2_000),
    ),
    "unknown",
    "a Compute cannot assess another implementation's revision",
  );
  const [namespaceKey, namespace] = [...objects].find(([, value]) => value.kind === "Namespace");
  objects.delete(namespaceKey);
  assert.equal(
    await driver.repositoryWorkerRestartDisposition(revision, AbortSignal.timeout(2_000)),
    "unknown",
    "absence of Git does not prove ownership of a missing namespace",
  );
  objects.set(namespaceKey, {
    ...namespace,
    metadata: {
      ...namespace.metadata,
      labels: { ...namespace.metadata.labels, "openclaw.dev/namespace": "another-namespace" },
    },
  });
  assert.equal(
    await driver.repositoryWorkerRestartDisposition(revision, AbortSignal.timeout(2_000)),
    "unknown",
    "a foreign namespace must not receive a positive assessment",
  );
  objects.set(namespaceKey, namespace);
  assert.equal(
    await driver.repositoryWorkerRestartDisposition(revision, AbortSignal.abort()),
    "unknown",
  );
});

test("a first dedicated deploy pass waits a bounded time for its node to pair", () =>
  checkInitialPairingWait(dedicatedFirstDeployFixture));

test("a pending dedicated deploy reports an unschedulable Pod or an unpaired node", () =>
  checkPendingScheduling(dedicatedFirstDeployFixture));
test("a pending dedicated deploy names a container image pull failure", () =>
  checkImagePullFailure(dedicatedFirstDeployFixture));
for (const embedded of [true, false]) {
  test(`a pending ${embedded ? "embedded" : "dedicated"} deploy fails a crash-looping runtime container`, () =>
    checkCrashLoopFailure(dedicatedFirstDeployFixture, embedded));
}
test("a pending dedicated deploy names a full Namespace Pod quota", () =>
  checkFullNamespacePodQuota(dedicatedFirstDeployFixture));
test("the Pod quota check reads only the revision's own workload Deployments", () =>
  checkQuotaWorkloadTopology((options) =>
    options.sandboxDriver
      ? nativeFirstDeployFixture(options)
      : dedicatedFirstDeployFixture(options),
  ));

test("an unpaired workspace node costs at most one bounded wait across passes", () =>
  checkBoundedPairingAcrossPasses(dedicatedFirstDeployFixture));

test("a node that pairs within its wait completes the pass that delivered its setup", () =>
  checkPairingCompletesInFirstReadyPass(dedicatedFirstDeployFixture));

test("a workspace node pairing budget carries over between passes", () =>
  checkPairingBudgetCarryover(dedicatedFirstDeployFixture));

test("a second Agent's deploy pass is not held up by another Agent's unpaired node", () =>
  checkIndependentAgentPairing(dedicatedFirstDeployFixture));

test("another Agent's due Work ends a first deploy's pairing wait at once", () =>
  checkPairingYieldsToDueWork(dedicatedFirstDeployFixture));

test("another Agent's due Work ends an activation's ack wait at once", () =>
  checkAcknowledgementYieldsToDueWork(dedicatedFirstDeployFixture));

test("activation fails with OpenClaw's reason when the Gateway cannot apply its workspace node", () =>
  checkActivationReportsGatewayRejection(dedicatedFirstDeployFixture));

test("without a status proxy a dedicated Codex Gateway keeps its workspace node in the pod spec", () =>
  checkActivationWithoutStatusProxy(dedicatedFirstDeployFixture));

test("a dedicated redeploy keeps the agent Service on the serving revision until activation", async () => {
  const { state, driver, revision, gatewayName, templates, read, prepare, markWorkloadsReady } =
    dedicatedFirstDeployFixture();
  state.connected = true;
  assert.equal((await prepare()).ready, false);
  markWorkloadsReady();
  assert.equal((await prepare()).ready, true);
  await driver.activateRevision(revision, authContext(revision));
  const serviceName = `agent-${digest(revision.agentId)}`;
  const servingSelector = read("Service", serviceName).spec.selector;
  assert.equal(servingSelector["openclaw.dev/revision"], revision.id);
  const successor = { ...structuredClone(revision), id: "revision-routed-2", revision: 2 };
  const successorName = `agent-${digest(revision.agentId)}-rev-${digest(successor.id)}`;
  const gatewayTemplates = templates.filter(({ name }) => name === gatewayName).length;
  // The serving Gateway exists, so the successor's Harness starts alone and the
  // Service does not select it before it is ready.
  assert.equal((await driver.prepareRevision(successor, authContext(successor))).ready, false);
  assert.ok(templates.some(({ name }) => name === successorName));
  assert.equal(templates.filter(({ name }) => name === gatewayName).length, gatewayTemplates);
  assert.deepEqual(read("Service", serviceName).spec.selector, servingSelector);
  // After successor readiness the Service still stays put until activation:
  // "dedicated Harness Service selector satisfies the gateway policy during cutover".
});

test(
  "dedicated replacement starts a candidate Gateway when the predecessor cannot enroll its workspace node",
  checkCandidateGatewayReplacement,
);

test(
  "namespace resolver selects exact, secure external ownership using a transport-only fixture",
  checkExternalNamespaceOwnership,
);

test(
  "an adopted split-layout storage namespace resolves as both tenant and storage target",
  checkAdoptedSplitLayoutResolution,
);

const stockTenantAdmission = {
  namespaceId: tenant.id,
  namespaceName: kubernetesNamespaceName(tenant.id),
  namespaceUid: "bce4498d-1008-40b5-bb61-98ecd86fdaee",
  policyVersion: "v1.36",
};
const replacementStockUid = "064498ad-479d-4758-83b9-2b2b94a944ad";

function stockInstallation() {
  const installation = buildSandboxInstallation();
  installation.backend = [];
  const compute = installation.drivers.compute.configuration;
  delete compute.network.gatewayClients;
  compute.gatewayRouting = gatewayRouting;
  compute.network.providerHarness = { mode: "namespace", port: 18790 };
  compute.network.excludedCidrs = boxCluster.excludedCidrs;
  compute.stockTenantAdmission = stockTenantAdmission;
  installation.drivers.sandbox = {
    id: "strands-box-sandbox",
    configuration: stockBoxSelection(stockTenantAdmission.namespaceName),
  };
  return installation;
}

test("stock tenant admission requires the exact managed tenant and bundled stock launcher", async (t) => {
  const installation = stockInstallation();
  const loaded = await loadInstallationFile(t, installation);
  assert.ok(loaded.computeDriver instanceof KubernetesComputeDriver);

  await assert.rejects(
    loadInstallationFile(t, installation, {
      environment: { OCC_INSTALLATION_SECRET_NAMESPACE: stockTenantAdmission.namespaceName },
    }),
    /Installation Secrets require a namespace outside the stock Box tenant/,
  );
  const differentCluster = structuredClone(installation);
  differentCluster.drivers.secret.configuration.authentication = {
    mode: "kubeconfig",
    ...conformanceKubeconfig,
  };
  await assert.rejects(loadInstallationFile(t, differentCluster), /same cluster settings/);
  for (const name of [undefined, "another-tenant"]) {
    installation.drivers.sandbox.configuration = stockBoxSelection(name);
    await assert.rejects(loadInstallationFile(t, installation), /matching stock Box launcher/);
  }
  for (const change of [
    { namespaceName: "another-tenant" },
    { namespaceId: "ns_someone_else" },
    { namespaceUid: "" },
    { policyVersion: "latest" },
    { acceptAnyUid: true },
  ]) {
    assert.throws(
      () =>
        new KubernetesComputeDriver(
          routedOptions({ stockTenantAdmission: { ...stockTenantAdmission, ...change } }),
        ),
      SharedConfigurationValidationError,
    );
  }
  assert.throws(
    () => new KubernetesComputeDriver({ ...twoClusterOptions(), stockTenantAdmission }),
    SharedConfigurationValidationError,
  );
});

// Only the SDK transport is simulated. Record every write, including an attempted
// Namespace apply: omitting a previously owned PSA key from that apply can remove it.
function stockTenantTransport() {
  const driver = new KubernetesComputeDriver(routedOptions({ stockTenantAdmission }));
  const namespace = driver.gatewayNamespaceManifest({ namespaceId: tenant.id });
  namespace.metadata.uid = stockTenantAdmission.namespaceUid;
  namespace.status = { phase: "Active" };
  Object.assign(namespace.metadata.labels, {
    "kubernetes.io/metadata.name": namespace.metadata.name,
    "pod-security.kubernetes.io/enforce": "baseline",
    "pod-security.kubernetes.io/enforce-version": "v1.36",
    "pod-security.kubernetes.io/audit-version": "v1.36",
    "pod-security.kubernetes.io/warn-version": "v1.36",
  });
  const state = { items: [namespace], writes: [], version: "v1.36.2-eks-fixture" };
  const missing = () => {
    throw Object.assign(new Error("Not found"), { statusCode: 404 });
  };
  const record = async (request) => state.writes.push(request);
  driver.apiClients = Promise.resolve({
    version: { getCode: async () => ({ gitVersion: state.version }) },
    core: {
      async listNamespace({ labelSelector }) {
        return labelSelector === "openclaw.dev/gateway-namespace"
          ? { items: structuredClone(state.items) }
          : namespaceListClient(state.items).listNamespace({ labelSelector });
      },
      async readNamespace({ name }) {
        return structuredClone(
          state.items.find((item) => item.metadata.name === name) ?? missing(),
        );
      },
      readNamespacedResourceQuota: missing,
      readNamespacedLimitRange: missing,
      patchNamespacedResourceQuota: record,
      patchNamespacedLimitRange: record,
      patchNamespace: record,
      deleteNamespace: record,
    },
    networking: { readNamespacedNetworkPolicy: missing, patchNamespacedNetworkPolicy: record },
  });
  return { driver, namespace, state };
}

test("composed Configuration storage rechecks the commissioned tenant before accessing ConfigMaps", async (t) => {
  const { configurationDriver } = await loadInstallationFile(t, stockInstallation());
  const configs = new FlakyConfigurationCoreV1Api();
  configurationDriver.client = Promise.resolve(configs);
  const { namespace } = stockTenantTransport();
  const name = namespace.metadata.name;
  const reset = () => {
    configs.namespaces.clear();
    configs.namespaces.set(name, structuredClone(namespace));
  };
  reset();
  const config = {
    namespaceId: tenant.id,
    id: "cfg_00000000-0000-4000-8000-000000000001",
    kind: "agent",
    generation: 1,
    createdAt: tenant.createdAt,
    values: {},
  };
  assert.deepEqual(await configurationDriver.create(config), config);
  assert.deepEqual(await configurationDriver.read(config), config);
  const namespacedCalls = () => {
    const { listNamespace: _list, ...calls } = configs.calls;
    return calls;
  };
  const nextConfig = { ...config, generation: 2 };
  const assertBlocked = async (reason) => {
    const before = namespacedCalls();
    for (const run of [
      () => configurationDriver.create({ ...config, id: "cfg_other" }),
      () => configurationDriver.read(config),
      () => configurationDriver.update(nextConfig),
      () => configurationDriver.delete(config),
    ]) {
      await assert.rejects(run(), /Stock tenant identity/, reason);
    }
    assert.deepEqual(namespacedCalls(), before, reason);
  };
  for (const [reason, drift] of [
    ["replacement UID", (ns) => (ns.metadata.uid = replacementStockUid)],
    [
      "missing PSA version",
      (ns) => delete ns.metadata.labels["pod-security.kubernetes.io/audit-version"],
    ],
    [
      "wrong enforcement",
      (ns) => (ns.metadata.labels["pod-security.kubernetes.io/enforce"] = "privileged"),
    ],
    [
      "different Gateway",
      (ns) => (ns.metadata.labels["openclaw-enterprise.io/gateway"] = "ffffffffffff"),
    ],
  ]) {
    reset();
    drift(configs.namespaces.get(name));
    await assertBlocked(reason);
  }
  // LIST still returns the commissioned UID. Only the later GET sees the replacement.
  reset();
  const read = configs.readNamespace.bind(configs);
  const mock = t.mock.method(configs, "readNamespace", async (request) => {
    const live = await read(request);
    live.metadata.uid = replacementStockUid;
    return live;
  });
  await assertBlocked("replacement between discovery and named read");
  mock.mock.restore();

  // A different OCE ID cannot adopt the commissioned Kubernetes name as an external tenant.
  const otherId = "ns_00000000-0000-4000-8000-000000000002";
  configs.namespaces.clear();
  const external = configs.addNamespace(otherId, "adopted");
  const alias = configs.namespaces.get(external);
  configs.namespaces.delete(external);
  alias.metadata.name = name;
  configs.namespaces.set(name, alias);
  const beforeAlias = namespacedCalls();
  await assert.rejects(
    configurationDriver.create({ ...config, namespaceId: otherId }),
    /Stock tenant identity/,
  );
  assert.deepEqual(namespacedCalls(), beforeAlias);

  reset();
  assert.deepEqual(await configurationDriver.update(nextConfig), nextConfig);
  await configurationDriver.delete(nextConfig);
  assert.equal(configs.configMaps.size, 0);

  // Other managed tenants in the same Installation retain normal placement.
  configs.addNamespace(otherId);
  const otherConfig = { ...config, namespaceId: otherId };
  assert.deepEqual(await configurationDriver.create(otherConfig), otherConfig);
  assert.equal(
    [...configs.configMaps.values()][0].metadata.namespace,
    kubernetesNamespaceName(otherId),
  );
});

test("the stock tenant keeps its operator-owned PSA labels while Compute maintains tenant resources", async () => {
  const { driver, state } = stockTenantTransport();
  assert.deepEqual(await driver.preflight(), { warnings: [] });
  assert.deepEqual(await driver.ensureNamespace(tenant), {
    namespaceId: tenant.id,
    namespaceReady: true,
  });
  assert.deepEqual(
    state.writes.map(({ body }) => body.kind),
    ["ResourceQuota", "LimitRange", "NetworkPolicy", "NetworkPolicy", "NetworkPolicy"],
  );
  assert.equal(
    (await driver.resolveSandboxNamespace(tenant)).name,
    stockTenantAdmission.namespaceName,
  );

  // Namespace deletion must wait until Restricted is restored and the binding is removed.
  state.writes.length = 0;
  const deleting = { ...tenant, status: "deleting" };
  const check = await driver.checkNamespaceDeletion(deleting, new AbortController().signal);
  assert.equal(check.deletionAllowed, false);
  assert.equal(check.failure, "permanent");
  assert.equal((await driver.deleteNamespace(deleting)).namespaceDeleted, false);
  assert.deepEqual(state.writes, []);

  // A different tenant still receives the normal managed Restricted apply.
  await driver.ensureNamespace({ ...tenant, id: "ns_different" });
  const apply = state.writes[0].body;
  assert.equal(apply.kind, "Namespace");
  assert.equal(apply.metadata.name, kubernetesNamespaceName("ns_different"));
  assert.equal(apply.metadata.labels["pod-security.kubernetes.io/enforce"], "restricted");
});

test("stock tenant resolution refuses drift before any tenant write", async (t) => {
  const cases = {
    missing: (_, state) => (state.items = []),
    recreated: (ns) => (ns.metadata.uid = replacementStockUid),
    inactive: (ns) => (ns.status.phase = "Terminating"),
    deleting: (ns) => (ns.metadata.deletionTimestamp = tenant.createdAt),
    external: (ns) => (ns.metadata.annotations["openclaw.dev/namespace-lifecycle"] = "external"),
    owner: (ns) => (ns.metadata.annotations["openclaw.dev/namespace-id"] = "ns_foreign"),
    gateway: (ns) => delete ns.metadata.labels["openclaw-enterprise.io/gateway"],
    duplicate: (ns, state) =>
      state.items.push({ ...ns, metadata: { ...ns.metadata, name: "other" } }),
    version: (_, state) => (state.version = "v1.35.9"),
  };
  for (const mode of ["enforce", "audit", "warn"]) {
    const label = `pod-security.kubernetes.io/${mode}`;
    cases[label] = (ns) => (ns.metadata.labels[label] = "privileged");
    cases[`${label}-version`] = (ns) => delete ns.metadata.labels[`${label}-version`];
  }
  const failures = new Map([
    ["missing", /pinned stock tenant Namespace is missing/],
    ["external", /requires restricted Pod Security/],
    ["owner", /Refusing an unowned Kubernetes namespace/],
    ["duplicate", /Multiple Kubernetes namespaces claim tenant/],
    ["version", /Stock tenant admission requires Kubernetes v1.36/],
  ]);
  for (const [name, drift] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { driver, namespace, state } = stockTenantTransport();
      await driver.preflight();
      drift(namespace, state);
      await assert.rejects(driver.resolveSandboxNamespace(tenant), {
        message:
          failures.get(name) ??
          /Stock tenant identity, lifecycle, Gateway membership or Pod Security/,
      });
      const result = await driver.ensureNamespace(tenant);
      assert.equal(result.namespaceReady, false);
      assert.equal(result.failure, "permanent");
      assert.deepEqual(state.writes, []);
    });
  }
  const changed = stockTenantTransport();
  const clients = await changed.driver.apiClients;
  const apply = clients.networking.patchNamespacedNetworkPolicy;
  clients.networking.patchNamespacedNetworkPolicy = async (request) => {
    await apply(request);
    if (request.body.metadata.name === "allow-gateway-ingress") {
      changed.namespace.metadata.uid = replacementStockUid;
    }
  };
  assert.equal((await changed.driver.ensureNamespace(tenant)).namespaceReady, false);
  assert.equal(changed.state.writes.length, 5);

  const { driver, state } = stockTenantTransport();
  for (const selection of [
    { ...tenant, existingNamespace: "other" },
    { ...tenant, id: "ns_different", existingNamespace: stockTenantAdmission.namespaceName },
  ]) {
    await assert.rejects(driver.resolveSandboxNamespace(selection), /cannot adopt/);
    assert.equal((await driver.ensureNamespace(selection)).namespaceReady, false);
  }
  assert.deepEqual(state.writes, []);
});

test("an adopted split-layout storage namespace passes preflight and is deleted with its Namespace", async () => {
  const { adopted, relabelled } = adoptedSplitLayoutNamespaces();
  let present = true;
  const deleted = [];
  const driver = new KubernetesComputeDriver(options());
  driver.apiClients = Promise.resolve({
    version: {
      async getCode() {
        return { gitVersion: "v1.35.0" };
      },
    },
    core: {
      async listNamespace(request) {
        if (request.labelSelector === "openclaw.dev/gateway-namespace") {
          return { items: present ? [structuredClone(adopted)] : [] };
        }
        return namespaceListClient(present ? [adopted, relabelled] : [relabelled]).listNamespace(
          request,
        );
      },
      async readNamespace({ name }) {
        if (present && name === adopted.metadata.name) {
          return structuredClone(adopted);
        }
        throw Object.assign(new Error("Not found"), { statusCode: 404 });
      },
      async deleteNamespace(request) {
        deleted.push(request);
        present = false;
      },
    },
    objects: {},
  });
  // The startup preflight refuses only storage namespaces without the tenant label.
  assert.deepEqual(await driver.preflight(), { warnings: [] });
  assert.deepEqual(await driver.deleteNamespace({ ...tenant, status: "deleting" }), {
    namespaceId: tenant.id,
    namespaceDeleted: true,
  });
  // Deleting the adopted namespace removes the Gateway state and Secrets it holds; the old
  // Harness namespace no longer belongs to the tenant and is left to the adopt finalize step.
  assert.deepEqual(deleted, [
    { name: adopted.metadata.name, body: { preconditions: { uid: adopted.metadata.uid } } },
  ]);
});

test("the two-cluster profile still refuses a tenant-labelled control namespace", async () => {
  const { adopted } = adoptedSplitLayoutNamespaces();
  const driver = new KubernetesComputeDriver(twoClusterOptions());
  driver.apiClients = Promise.resolve({
    core: {
      async listNamespace() {
        return { items: [] };
      },
      async readNamespace({ name }) {
        if (name === adopted.metadata.name) {
          return structuredClone(adopted);
        }
        throw Object.assign(new Error("Not found"), { statusCode: 404 });
      },
      async deleteNamespace() {
        assert.fail("a mislabelled control namespace must not be deleted");
      },
    },
  });
  driver.executionApiClients = driver.apiClients;
  // Adoption applies to single-cluster tenants only; the separate control target keeps its
  // storage-only labels, so a tenant label there is foreign ownership.
  assert.deepEqual(await driver.deleteNamespace({ ...tenant, status: "deleting" }), {
    namespaceId: tenant.id,
    namespaceDeleted: false,
    failure: "permanent",
  });
});

test(
  "Kubernetes namespace deletion waits for Sandbox namespace cleanup",
  checkSandboxCleanupBeforeNamespaceDeletion,
);

test(
  "a Namespace deletion refused with HTTP 403 reports the tenant access hint",
  checkNamespaceDeletionPermissionHint,
);

test(
  "a never-ready OCC-owned Namespace deletes without tenant grants or participant cleanup",
  checkNeverReadyNamespaceDeletion,
);

test(
  "a 403 listing repository material workloads reports the tenant access hint",
  checkRepositoryWorkloadPermissionHint,
);

test(
  "a 403 reconciling broker ingress policy reports no tenant access hint",
  checkBrokerIngressDenialHasNoTenantHint,
);

test(
  "explicit existing namespace adoption claims tenant identity only after security checks",
  checkExistingNamespaceAdoption,
);

test(
  "existing namespace teardown deletes OCE-owned orphans and keeps everything else",
  checkAdoptedNamespaceOrphanTeardown,
);

// The worker logs a failed ensure's reason, so the reason never carries response text and stays
// loggable: other failures map to fixed texts, and the Driver's own refusals are cleaned and cut.
test("a failed Namespace ensure reports a fixed or cleaned, bounded reason", async (t) => {
  const { KubernetesApiUnavailableError } =
    await import("../../apps/controller/src/drivers/kubernetes/client.ts");
  const selection = { ...tenant, status: "provisioning", existingNamespace: "customer-support" };
  const ensure = (readNamespace, namespace = selection) => {
    const driver = createKubernetesComputeDriver(options());
    driver.waitBeforeRetry = async () => {};
    driver.apiClients = Promise.resolve({ core: { readNamespace } });
    driver.executionApiClients = driver.apiClients;
    return driver.ensureNamespace(namespace);
  };
  const failed = (failure, reason) => ({
    namespaceId: tenant.id,
    namespaceReady: false,
    failure,
    reason,
  });
  const unreachable = "The Kubernetes API server is unreachable.";
  for (const [error, failure, reason] of [
    [new KubernetesApiUnavailableError("https://192.0.2.1:6443"), "retryable", unreachable],
    [
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 192.0.2.1:6443"), {
          code: "ECONNREFUSED",
        }),
      }),
      "retryable",
      unreachable,
    ],
    [
      Object.assign(new Error('namespaces "other-tenant" is invalid'), { statusCode: 422 }),
      "permanent",
      "A Namespace preparation request failed with HTTP status 422.",
    ],
    // A malformed request, an expired controller token and a missing grant fail at once too:
    // retrying cannot change the answer until an operator acts.
    ...[400, 401, 403].map((statusCode) => [
      Object.assign(new Error("refused"), { statusCode }),
      "permanent",
      `A Namespace preparation request failed with HTTP status ${statusCode}.`,
    ]),
  ]) {
    assert.deepEqual(
      await ensure(async () => {
        throw error;
      }),
      failed(failure, reason),
    );
  }
  // request() makes its deadline right before the read, which lets it lapse in flight.
  let deadline;
  const timeout = t.mock.method(AbortSignal, "timeout", () => {
    deadline = new AbortController();
    return deadline.signal;
  });
  const timedOut = await ensure(async () => {
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    throw deadline.signal.reason;
  });
  timeout.mock.restore();
  assert.deepEqual(timedOut, failed("retryable", "Kubernetes API request timed out."));
  // A refusal's characters the worker log refuses become "_", and a long one is cut to 256.
  const missing = await ensure(
    async () => {
      throw Object.assign(new Error("not found"), { statusCode: 404 });
    },
    { ...selection, existingNamespace: `customer-support,${"x".repeat(260)}` },
  );
  const shown = `Existing Kubernetes namespace customer-support_${"x".repeat(206)}...`;
  assert.equal(shown.length, 256);
  assert.deepEqual(missing, failed("permanent", shown));
});

test(
  "dedicated Agent shared claims retain ownership inside an existing tenant namespace",
  checkSharedWorkspaceClaimOwnership,
);

test("Namespace deletion removes only its owned Gateway target after data-plane loss", async () => {
  for (const external of [false, true]) {
    for (const foreign of [false, true]) {
      const calls = [];
      const driver = new KubernetesComputeDriver(twoClusterOptions());
      let gateway = driver.gatewayNamespaceManifest({ namespaceId: tenant.id });
      gateway.metadata.uid = "owned-gateway-namespace-uid";
      if (foreign) {
        gateway.metadata.annotations["openclaw.dev/namespace-id"] = "ns_other";
      }
      const target = gateway.metadata.name;
      // Exercise the actual delete lifecycle with an absent managed target or an
      // external namespace whose logical claim is gone. Never delete that external namespace.
      driver.apiClients = Promise.resolve({
        core: {
          async listNamespace() {
            return { items: [] };
          },
          async readNamespace({ name }) {
            if (name === target && gateway !== undefined) {
              return structuredClone(gateway);
            }
            if (external && name === "customer-support") {
              return { apiVersion: "v1", kind: "Namespace", metadata: { name } };
            }
            throw Object.assign(new Error("Not found"), { statusCode: 404 });
          },
          async deleteNamespace({ name, body }) {
            assert.equal(name, target);
            assert.equal(body.preconditions.uid, gateway.metadata.uid);
            calls.push("delete-gateway");
            gateway = undefined;
          },
        },
      });
      driver.executionApiClients = driver.apiClients;
      const { reconcileNamespaceLifecycle } =
        await import("../../packages/occ/src/namespace-lifecycle.ts");
      const result = await reconcileNamespaceLifecycle(
        driver,
        [
          {
            id: "provider",
            hooks: {
              async ensureNamespace() {
                assert.fail("Deletion must not run setup.");
              },
              async deleteNamespace() {
                calls.push("provider-cleanup");
                return { namespaceId: tenant.id, namespaceDeleted: true };
              },
            },
          },
        ],
        {
          ...tenant,
          status: "deleting",
          ...(external ? { existingNamespace: "customer-support" } : {}),
        },
        "deleted",
        new AbortController().signal,
        () => {},
      );
      assert.deepEqual(result, {
        namespaceId: tenant.id,
        namespaceDeleted: !foreign,
        ...(foreign ? { failure: "permanent" } : {}),
      });
      assert.deepEqual(
        calls,
        foreign ? [] : external ? ["delete-gateway"] : ["provider-cleanup", "delete-gateway"],
      );
    }
  }
});

test(
  "native Gateway listeners cannot overlap the private runtime status port",
  checkNativeGatewayListenerPorts,
);

test(
  "Agent MCP Apps settings cannot move the sandbox listener onto the runtime status port",
  checkMcpAppsListenerPorts,
);

test(
  "sandbox routing keeps generated HTML off the administrative origin and backend",
  checkSandboxPreviewRouting,
);

// Preparation renders the native hook relay and the sandbox route into a dedicated Agent's
// document, and refused a caller's conflicting value only after a dedicated deployment had
// stopped its predecessors (findings 2315, 2317). Deployment admission now names the setting.
test(
  "deployment admission refuses the Compute-rendered settings preparation refuses",
  checkRenderedGatewaySettingsAdmission,
);

test(
  "two-cluster Compute refuses a harness routing hostname that parses as another address",
  checkHarnessRoutingHostnames,
);

test("two-cluster Compute rejects invalid harness routing settings", checkHarnessRoutingSettings);

test(
  "public Gateway domains reserve preview hosts and reject ambiguous routes",
  checkPublicRoutingDomains,
);

test(
  "sandbox routing caps the domain length and requires two labels",
  checkSandboxRoutingDomainLimits,
);

test(
  "gateway routing caps the Gateway name at a label value's 63 characters",
  checkGatewayRoutingNameLimits,
);

test(
  "Kubernetes preserves explicit human proxy identities alongside workspace access",
  checkTrustedProxyIdentities,
);

test("HTTP completion resolution preserves scope, opt-out and revision-specific routing", () => {
  checkHttpCompletionResolution();
});

test("browser delegation uses stable native subjects and revision-owned Gateway-only credentials", async () => {
  const fixture = dedicatedFirstDeployFixture();
  const { driver, revision, objects, read, key } = fixture;
  revision.configuration = {
    ...revision.configuration,
    gateway: {
      ...revision.configuration.gateway,
      controlUi: { enabled: true, allowedOrigins: ["https://agent.example.test"] },
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-occ-identity",
          requiredHeaders: ["x-openclaw-scopes"],
          allowUsers: ["occ-workspace-files"],
        },
        identityScopes: { "occ-workspace-files": ["operator.admin"] },
      },
    },
  };
  const input = { installationId: "installation-a", principalId: "principal-a", mode: "chat" };
  const request = (value = input, target = revision) =>
    driver.getGatewayBrowserRequest(target, value, AbortSignal.timeout(1000));
  // Access cannot create a credential; only normal revision preparation provisions one.
  await assert.rejects(request(), /browser credential is unavailable/);
  assert.equal(
    [...objects.values()].some((object) => object.metadata.name.startsWith("browser-delegation-")),
    false,
  );
  await fixture.prepare();
  const secret = [...objects.values()].find(
    (object) => object.kind === "Secret" && object.metadata.name.startsWith("browser-delegation-"),
  );
  assert.ok(secret);
  assert.equal(secret.immutable, true);
  const original = structuredClone(secret);
  const first = await request();
  assert.equal(
    first.headers["x-occ-identity"],
    `oce:v1:${createHash("sha256").update('["installation-a","principal-a"]').digest("hex")}`,
  );
  assert.equal(
    first.subject,
    first.headers["x-occ-identity"],
    "audit attribution must name the exact native identity",
  );
  assert.equal(first.headers["x-openclaw-scopes"], "operator.sessions.write");
  assert.match(first.headers["x-occ-browser-key"], /^[a-f0-9]{64}$/);
  assert.equal(
    first.headers["x-occ-browser-key"],
    Buffer.from(secret.data["browser-key"], "base64").toString(),
  );
  const admin = await request({ ...input, mode: "admin" });
  assert.equal(admin.headers["x-occ-identity"], first.headers["x-occ-identity"]);
  assert.equal(admin.headers["x-openclaw-scopes"], "operator.admin");
  const other = await request({ ...input, principalId: "principal-b" });
  assert.notEqual(other.headers["x-occ-identity"], first.headers["x-occ-identity"]);
  assert.notEqual(
    (await request({ ...input, installationId: "installation-b" })).headers["x-occ-identity"],
    first.headers["x-occ-identity"],
  );
  await fixture.prepare();
  assert.deepEqual(
    read("Secret", secret.metadata.name),
    original,
    "reconciliation must preserve the active revision credential",
  );
  const gateway = read("Deployment", fixture.gatewayName).spec.template.spec;
  const mount = gateway.containers[0].volumeMounts.find(
    ({ name }) => name === "browser-delegation",
  );
  assert.deepEqual(mount, {
    name: "browser-delegation",
    mountPath: "/var/run/openclaw/browser-delegation",
    readOnly: true,
  });
  assert.equal(
    gateway.volumes.find(({ name }) => name === "browser-delegation").secret.secretName,
    secret.metadata.name,
  );
  for (const deployment of [...objects.values()].filter(
    (object) => object.kind === "Deployment" && object.metadata.name !== fixture.gatewayName,
  )) {
    assert.equal(
      JSON.stringify(deployment).includes(secret.metadata.name),
      false,
      "Harness must never receive the browser credential",
    );
  }
  await assert.rejects(
    request(input, { ...revision, id: "unprepared-revision" }),
    /browser credential is unavailable/,
  );
  objects.delete(key("Secret", secret.metadata.name));
  await assert.rejects(request(), /browser credential is unavailable/);
});

test("gateway browser routes preserve delegated authority while machine and node routes remove it", () => {
  const driver = createKubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
  );
  const revision = routedRevision(driver);
  revision.configuration.gateway.controlUi = {
    enabled: true,
    allowedOrigins: ["https://agent.example.test"],
  };
  revision.configuration.gateway.auth.trustedProxy.requiredHeaders = ["x-openclaw-scopes"];
  const ownership = { namespaceId: tenant.id, agentId: revision.agentId };
  const namespace = { name: kubernetesNamespaceName(tenant.id), plane: "execution" };
  const service = driver.service("browser-gateway", ownership, namespace, {});
  const route = driver.gatewayRoute(revision, ownership, namespace, service);
  const browserRules = route.spec.rules.filter((rule) =>
    rule.matches.some(({ path }) => path.value.startsWith("/native-browser/")),
  );
  assert.equal(browserRules.length, 2);
  assert.deepEqual(
    browserRules.map(({ matches }) => matches[0].path),
    [
      {
        type: "Exact",
        value: `/native-browser/namespaces/${tenant.id}/agents/${revision.agentId}`,
      },
      {
        type: "PathPrefix",
        value: `/native-browser/namespaces/${tenant.id}/agents/${revision.agentId}/`,
      },
    ],
  );
  for (const rule of browserRules) {
    const headers = rule.filters.find(
      ({ type }) => type === "RequestHeaderModifier",
    ).requestHeaderModifier;
    // Only the trusted controller can reach this private, service-key protected route.
    for (const name of ["x-occ-identity", "x-occ-browser-key", "x-openclaw-scopes"]) {
      assert.equal(
        headers.set.some((header) => header.name === name),
        false,
      );
      assert.equal(headers.remove.includes(name), false);
    }
    assert.ok(headers.remove.includes("authorization"));
    assert.ok(headers.remove.includes("cookie"));
    assert.deepEqual(rule.backendRefs, [
      { group: "", kind: "Service", name: service.metadata.name, port: 8080 },
    ]);
  }
  for (const mode of ["operator", "chat", "node", "node-transfer"]) {
    assert.ok(
      driver
        .gatewayRouteHeaderFilter(mode)
        .requestHeaderModifier.remove.includes("x-occ-browser-key"),
    );
  }
  // HTTP completions retain the scoped machine route, not browser delegation.
  const chatHeaders = driver.gatewayRouteHeaderFilter("chat").requestHeaderModifier;
  assert.deepEqual(chatHeaders.set.slice(0, 2), [
    { name: "x-occ-identity", value: "occ-workspace-files" },
    { name: "x-openclaw-scopes", value: "operator.sessions.write" },
  ]);
  const rendered = driver.kubernetesGatewayConfigurationDocument(revision.configuration);
  assert.deepEqual(rendered.gateway.auth.trustedProxy.delegation, {
    credentialFile: "/var/run/openclaw/browser-delegation/browser-key",
  });
  assert.equal(rendered.gateway.auth.trustedProxy.deviceAutoApprove, undefined);
  for (const delegation of [
    { ...rendered.gateway.auth.trustedProxy.delegation, authority: "oce" },
    { ...rendered.gateway.auth.trustedProxy.delegation, subjectPrefix: "oce:v1:" },
    { credentialFile: "/unsupported/browser-key" },
  ]) {
    assert.throws(
      () => driver.validateGatewaySettings({ gateway: { auth: { trustedProxy: { delegation } } } }),
      /delegation/,
    );
  }
});

test("gateway routing derives stable endpoints and exact Envoy HTTPRoutes", async () => {
  await checkGatewayEndpointsAndRoutes();
});

test(
  "Kubernetes refuses native listener addresses that cannot serve its Pod-facing routes",
  checkPodFacingGatewayListeners,
);

test("Kubernetes renders an all-interfaces native listener when gateway.bind is omitted or auto", async () => {
  // Native resolves omitted and auto to 127.0.0.1 unless it detects a container, and
  // containerd on cgroup v2 leaves no marker it recognizes. The rendered document, not
  // native detection, must put the listener on the Pod IP that Services target.
  for (const [gateway, bind] of [
    [{}, "lan"],
    [{ bind: "auto" }, "lan"],
    [{ bind: "lan" }, "lan"],
    [{ bind: "custom", customBindHost: "0.0.0.0" }, "custom"],
  ]) {
    const { revision, read, prepare } = dedicatedFirstDeployFixture();
    delete revision.configuration.gateway.bind;
    Object.assign(revision.configuration.gateway, gateway);
    await prepare();
    const rendered = JSON.parse(
      read(
        "ConfigMap",
        `gateway-${digest(revision.agentId)}-rev-${digest(revision.id)}`,
        kubernetesNamespaceName(tenant.id),
      ).data["openclaw.json"],
    );
    assert.equal(rendered.gateway.bind, bind, JSON.stringify(gateway));
  }
});

test("Kubernetes keeps a revision's gateway document rendered before the lan bind", async (t) => {
  // A two-cluster Installation's gateway document carries the execution cluster's CA beside it.
  const directory = await temporaryDirectory(t, "oce-execution-ca-");
  const certificate = join(directory, "execution-ca.pem");
  const generated = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      join(directory, "execution-ca.key"),
      "-out",
      certificate,
      "-subj",
      "/CN=execution-ca",
    ],
    { encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.stderr || generated.error?.message);
  const executionCluster = {
    ...twoClusterOptions().executionCluster,
    caBundle: await readFile(certificate, "utf8"),
  };
  await t.test(
    "execution trust accepts certificate chains and rejects malformed or oversized bundles",
    () => {
      const admit = (caBundle) =>
        createKubernetesComputeDriver({
          ...twoClusterOptions(),
          executionCluster: { ...executionCluster, caBundle },
        });
      assert.doesNotThrow(() =>
        admit(`\n${executionCluster.caBundle}\n${executionCluster.caBundle}\n`),
      );
      // Delimiters alone cannot establish trust: DER parsing must still succeed. Repeated
      // unterminated markers also exercise the input that caused repeated regex rescanning.
      for (const [bundle, code, message] of [
        [" \n ", "INVALID_FORMAT", /only PEM certificates/],
        [
          "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----",
          "INVALID_FORMAT",
          /invalid certificate/,
        ],
        [`${executionCluster.caBundle}unexpected`, "INVALID_FORMAT", /only PEM certificates/],
        ["-----BEGIN CERTIFICATE-----\n".repeat(1024), "INVALID_FORMAT", /only PEM certificates/],
        ["-----BEGIN CERTIFICATE-----\n".repeat(3000), "TOO_LONG", /maxLength/],
      ]) {
        assert.throws(
          () => admit(bundle),
          (error) => {
            assert.ok(error instanceof SharedConfigurationValidationError);
            assert.equal(error.error.details[0].path, "/executionCluster/caBundle");
            assert.equal(error.error.details[0].code, code);
            assert.match(error.error.details[0].message, message);
            return true;
          },
        );
      }
    },
  );
  const endpoint = "https://models.example.test/api/v1";
  for (const [bind, modelEndpoint, cluster] of [
    [undefined, undefined],
    ["auto", undefined],
    ["lan", undefined],
    [undefined, endpoint],
    ["auto", endpoint],
    ["lan", endpoint],
    [undefined, undefined, executionCluster],
    [undefined, endpoint, executionCluster],
  ]) {
    const computeOptions = {
      ...(cluster === undefined ? {} : { executionCluster: cluster }),
      ...(modelEndpoint === undefined
        ? {}
        : {
            runtime: {
              transportSecretPrefix: "transport",
              gatewayStorageClassName: "local-path",
              modelProvider: { protocol: "openai-responses", baseUrl: modelEndpoint },
            },
          }),
    };
    const { driver, revision, objects, records, state, context } = workspaceSetupFixture(
      false,
      true,
      undefined,
      computeOptions,
    );
    if (computeOptions.executionCluster !== undefined) {
      // One stand-in API serves both clusters.
      driver.executionApiClients = driver.apiClients;
    }
    revision.configuration = structuredClone(revision.configuration);
    if (bind !== undefined) {
      revision.configuration.gateway.bind = bind;
    }
    state.ready = true;
    assert.equal((await driver.prepareRevision(revision, context)).ready, true);
    const documentKey = [...objects.keys()].find((key) =>
      key.endsWith(`:gateway-${digest(revision.agentId)}-rev-${digest(revision.id)}`),
    );
    const current = structuredClone(objects.get(documentKey));
    assert.equal(current.data["execution-ca.pem"], computeOptions.executionCluster?.caBundle);
    const rendered = JSON.parse(current.data["openclaw.json"]);
    assert.equal(rendered.gateway.bind, "lan");
    if (modelEndpoint !== undefined) {
      assert.equal(rendered.agents.defaults.model, "codex/openai-compatible/gpt-5");
      assert.equal(revision.configuration.agents.defaults.model, "codex/gpt-5");
    }
    // Earlier controllers wrote an omitted or auto bind as submitted; that rendering differed
    // from the current one only in this key. Kubernetes refuses edits to an immutable
    // ConfigMap, so re-preparing a revision prepared then (as maintenance and recovery do)
    // must keep that document instead of failing.
    const earlier = structuredClone(rendered);
    if (bind === "auto") {
      earlier.gateway.bind = bind;
    } else {
      delete earlier.gateway.bind;
    }
    const kept = {
      ...current,
      data: { ...current.data, "openclaw.json": JSON.stringify(earlier) },
    };
    objects.set(documentKey, structuredClone(kept));
    const writes = records.length;
    if (bind === "lan") {
      // An explicit lan bind always rendered lan: nothing earlier to keep.
      await assert.rejects(
        driver.prepareRevision(revision, context),
        /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
      );
    } else {
      assert.equal((await driver.prepareRevision(revision, context)).ready, true);
      assert.deepEqual(objects.get(documentKey).data, kept.data, "the earlier document stays");
    }
    assert.equal(
      records.slice(writes).some(({ kind }) => kind === "ConfigMap"),
      false,
      "an immutable gateway document is never rewritten",
    );
    if (modelEndpoint !== undefined && bind !== "lan") {
      // The earlier-document allowance changes only bind. It cannot erase the
      // source endpoint projection while adopting an immutable revision.
      const unprojected = structuredClone(earlier);
      unprojected.agents.defaults.model = "codex/gpt-5";
      objects.set(documentKey, {
        ...structuredClone(current),
        data: { ...current.data, "openclaw.json": JSON.stringify(unprojected) },
      });
      await assert.rejects(
        driver.prepareRevision(revision, context),
        /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
      );
    }
    if (modelEndpoint !== undefined) {
      // Before the projection set nativeCodexRouting, Compute rendered custom-endpoint
      // Codex revisions without it (openclaw/openclaw#216474). Re-preparing a revision
      // prepared then must keep that document instead of failing, alone and beside the
      // earlier lan-bind rendering.
      for (const base of bind === "lan" ? [rendered] : [rendered, earlier]) {
        const beforeRouting = structuredClone(base);
        delete beforeRouting.models.providers.codex.nativeCodexRouting;
        const keptRouting = {
          ...structuredClone(current),
          data: { ...current.data, "openclaw.json": JSON.stringify(beforeRouting) },
        };
        objects.set(documentKey, structuredClone(keptRouting));
        assert.equal((await driver.prepareRevision(revision, context)).ready, true);
        assert.deepEqual(
          objects.get(documentKey).data,
          keptRouting.data,
          "the pre-nativeCodexRouting document stays",
        );
      }
    }
    // Any other difference, such as a loopback bind, is still refused.
    const tampered = structuredClone(rendered);
    tampered.gateway.bind = "loopback";
    objects.set(documentKey, {
      ...structuredClone(current),
      data: { ...current.data, "openclaw.json": JSON.stringify(tampered) },
    });
    await assert.rejects(
      driver.prepareRevision(revision, context),
      /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
    );
  }
});

test(
  "agent provisioning validation reuses native trusted-proxy admission before cluster access",
  checkTrustedProxyProvisioningAdmission,
);

test("gateway routing startup validation and namespace membership fail closed", async () => {
  for (const endpointPort of [0, -1, 65536, 443.5, "443"]) {
    assert.throws(
      () =>
        createKubernetesComputeDriver(
          routedOptions({
            gatewayRouting: { ...gatewayRouting, endpointPort },
          }),
        ),
      SharedConfigurationValidationError,
    );
  }
  for (const envoyHttpsTargetPort of [0, -1, 65536, 443.5, "10443"]) {
    assert.throws(
      () =>
        createKubernetesComputeDriver(
          routedOptions({
            gatewayRouting: { ...gatewayRouting, envoyHttpsTargetPort },
          }),
        ),
      SharedConfigurationValidationError,
    );
  }
  for (const invalidGatewayRouting of [
    { ...gatewayRouting, hostname: "agents.example.internal:443" },
    { ...gatewayRouting, hostname: "https://agents.example.internal" },
    { ...gatewayRouting, hostname: " " },
    { ...gatewayRouting, hostname: 42 },
    { ...gatewayRouting, gatewayName: "OCE" },
    { ...gatewayRouting, gatewayNamespace: "openclaw/system" },
    { ...gatewayRouting, envoyNamespace: "envoy/system" },
  ]) {
    assert.throws(
      () => createKubernetesComputeDriver(routedOptions({ gatewayRouting: invalidGatewayRouting })),
      SharedConfigurationValidationError,
    );
  }

  assert.throws(
    () => createKubernetesComputeDriver(options({ gatewayRouting })),
    SharedConfigurationValidationError,
  );

  const driver = createKubernetesComputeDriver(routedOptions());
  const namespace = {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name: "customer-support",
      resourceVersion: "7",
      labels: {
        "pod-security.kubernetes.io/enforce": "restricted",
        "pod-security.kubernetes.io/audit": "restricted",
        "pod-security.kubernetes.io/warn": "restricted",
      },
      annotations: { "openclaw.dev/namespace-lifecycle": "external" },
    },
    status: { phase: "Active" },
  };
  const patches = [];
  driver.apiClients = Promise.resolve({
    core: {
      async patchNamespace(request) {
        patches.push(structuredClone(request));
        namespace.metadata.labels = {
          ...namespace.metadata.labels,
          ...request.body.metadata.labels,
        };
        namespace.metadata.annotations = {
          ...namespace.metadata.annotations,
          ...request.body.metadata.annotations,
        };
      },
      async readNamespace() {
        return structuredClone(namespace);
      },
    },
  });

  await driver.claimExistingNamespace(namespace, { namespaceId: tenant.id });
  assert.equal(patches.length, 1);
  assert.equal(patches[0].fieldManager, "openclaw-enterprise-compute");
  assert.deepEqual(patches[0].body.metadata.labels, {
    "openclaw.dev/namespace": tenant.id,
    "openclaw.dev/gateway-namespace": tenant.id,
    "openclaw-enterprise.io/gateway": digest(
      `${gatewayRouting.gatewayNamespace}/${gatewayRouting.gatewayName}`,
    ),
  });
  assert.deepEqual(patches[0].body.metadata.annotations, {
    "openclaw.dev/namespace-id": tenant.id,
  });

  await driver.claimExistingNamespace(namespace, { namespaceId: tenant.id });
  assert.equal(patches.length, 1);
});

test(
  "Kubernetes drivers require explicit authentication, images, and production policy",
  checkKubernetesConfigurationRequirements,
);

test(
  "the canonical Kubernetes runtime validates the dedicated Codex model endpoint",
  validateDedicatedCodexModelEndpoint,
);

test(
  "every NetworkPolicy peer namespace must be a Kubernetes namespace name",
  checkNetworkPolicyPeerNamespaces,
);

test(
  "the canonical Kubernetes runtime validates native OpenClaw session capacity",
  validateNativeOpenClawSessionCapacity,
);

test(
  "dedicated Codex localhost seccomp profile is validated and rendered only on the Agent container",
  renderDedicatedCodexSeccompProfile,
);

test("channel Gateways route only provider traffic through the process-wide channel proxy", () => {
  const runtime = {
    transportSecretPrefix: "transport",
    gatewayStorageClassName: "local-path",
    channelEgress: channelEgressOptions,
  };
  const ownership = { namespaceId: tenant.id, agentId: "agent-routed", revisionId: "revision-1" };
  const namespace = { name: kubernetesNamespaceName(tenant.id), plane: "execution" };
  const routing = (providers) => ({
    providers,
    drivers: [],
    destinations: [],
    proxyUrl: "http://channel-egress.envoy-gateway-system.svc:10001",
    binding: {
      id: "binding-1",
      namespaceId: tenant.id,
      namespace: namespace.name,
      agentId: ownership.agentId,
      revisionId: ownership.revisionId,
      policyHash: "policy",
      port: 10001,
      state: "reserved",
    },
  });
  const render = (driver, providers, gatewayTracing) =>
    Object.fromEntries(
      driver
        .deployment({
          name: "teams-gateway",
          ownership,
          namespace,
          images: { runtime: "gateway:local", workspaceSetup: driver.options.images.gateway },
          serviceAccountName: "teams-gateway",
          program: { kind: "gateway" },
          environment: {},
          loggingLevel: "info",
          configuration: driver.gatewayConfiguration(routedRevision(driver), undefined, namespace),
          enabledChannels: routing(providers),
          gatewayTracing,
        })
        .spec.template.spec.containers[0].env.map(({ name, value }) => [name, value]),
    );
  for (const executionCluster of [undefined, twoClusterOptions().executionCluster]) {
    const driver = createKubernetesComputeDriver({
      ...teamsOptions({ runtime }),
      ...(executionCluster === undefined ? {} : { executionCluster }),
    });
    const env = render(driver, ["msteams"]);
    // The Teams SDK follows Node's process-wide proxy, so Envoy sees every CONNECT it makes.
    assert.equal(env.NODE_USE_ENV_PROXY, "1");
    assert.equal(env.HTTPS_PROXY, routing([]).proxyUrl);
    // Compute-assigned Harness and peer status routes are not channel destinations: through
    // the Agent's listener, Envoy would refuse them and the Gateway could not reach its Harness.
    const bypass = env.NO_PROXY.split(",");
    const peers = ["APP_SERVER_URL", "OPENCLAW_PEER_PLUGIN_STATUS_URL"].filter(
      (name) => env[name] !== undefined,
    );
    assert.deepEqual(
      peers,
      executionCluster === undefined
        ? ["APP_SERVER_URL"]
        : ["APP_SERVER_URL", "OPENCLAW_PEER_PLUGIN_STATUS_URL"],
    );
    for (const name of peers) {
      assert.ok(bypass.includes(new URL(env[name]).hostname), name);
    }
    // Every channel Gateway gets the same proxy environment, whatever its providers.
    assert.deepEqual(render(driver, ["slack"]), env);
    assert.equal(env.HTTP_PROXY, undefined);
    if (executionCluster === undefined) {
      const authority = "trace-collector.telemetry.svc:4318";
      const traced = render(driver, ["msteams", "slack"], { authority, hasPrivateCa: true });
      assert.equal(traced.HTTPS_PROXY, env.HTTPS_PROXY);
      assert.deepEqual(traced.NO_PROXY.split(","), [...bypass, authority]);
      assert.equal(traced.no_proxy, traced.NO_PROXY);
    }
  }
});

test(
  "retired OAuth Harness authentication fails closed before workload preparation",
  rejectRetiredOAuthHarnessAuthentication,
);

test(
  "Harness authentication method admission names the Agent setting for its topology",
  validateHarnessAuthenticationMethod,
);

test(
  "dedicated Codex admission rejects settings its Gateway entrypoint cannot rewrite",
  rejectUnrenderableCodexSettings,
);

test(
  "deployment admission refuses Gateway breakers before a dedicated deployment stops its predecessors",
  refuseGatewayBreakersBeforeDedicatedCutover,
);

test(
  "Kubernetes Compute refuses another spelling of a plugin entry key it renders",
  rejectPluginEntryKeyVariants,
);

test(
  "the OpenClaw Configuration environment mirror follows the runtime pin",
  checkOpenClawConfigurationEnvironmentPin,
);

test(
  "admission refuses a plugin secret input whose unset variable stops any Gateway",
  validatePluginSecretInputs,
);

test(
  "preparation still refuses a gateway password Compute does not generate",
  rejectUnmanagedGatewayPasswordDuringPreparation,
);

test("dedicated OpenClaw gateway receives Agent plugin approvers without plugin selections", () => {
  const native = nativeModelAdmission();
  const driver = new KubernetesComputeDriver(options(), native);
  const namespaceAddress = { name: kubernetesNamespaceName(tenant.id), plane: "execution" };
  const agentId = "agent-native-approvers";
  const revision = {
    id: "revision-native-approvers",
    namespaceId: tenant.id,
    agentId,
    development: true,
    revision: 1,
    configurationId: "cfg-native-approvers",
    configurationKind: "agent",
    configurationGeneration: 1,
    configuration: createHarnessConfiguration("openclaw", "gpt-5"),
    harness: { id: "openclaw", version: "1.0.0", mode: "dedicated" },
    sandboxDriverId: native.sandboxDriver.id,
    ...native.revision,
    compute: { id: driver.id, implementation: driver.implementation },
    servicePrincipalId: "service-principal-native-approvers",
    createdAt: tenant.createdAt,
    pluginApprovers: [],
  };
  admitRevisionHarness(driver, revision);
  const snapshot = driver.pluginRuntimeSnapshot(revision);
  assert.deepEqual(snapshot?.runtime, { kind: "openclaw", selections: {}, pluginApprovers: [] });
  const gateway = driver.deployment({
    name: "gateway-native-approvers",
    ownership: { namespaceId: tenant.id, agentId },
    namespace: namespaceAddress,
    images: { runtime: "gateway:local", workspaceSetup: driver.options.images.gateway },
    serviceAccountName: "gateway-native-approvers",
    program: { kind: "gateway" },
    environment: {},
    loggingLevel: "info",
    pluginRuntime: snapshot,
  });
  const pod = gateway.spec.template.spec;
  const env = pod.containers[0].env.map(({ name }) => name);
  assert.equal(
    pod.volumes.find(({ name }) => name === "openclaw-plugin-runtime")?.configMap?.name,
    snapshot.name,
  );
  assert.ok(env.includes("OPENCLAW_PLUGIN_RUNTIME_MANIFEST"));
  assert.equal(env.includes("OPENCLAW_PLUGIN_STATUS_PORT"), false);
});

test("dedicated OpenClaw renders an enrolled Harness without exposing model credentials to its gateway", async () => {
  const provisions = [];
  const sandboxDriver = recordingNativeSandbox(provisions);
  const fixture = nativeFirstDeployFixture({
    sandboxDriver,
    revision: nativeSandboxRevision(sandboxDriver.id, "info"),
    nativeOpenClawSessionCapacity: 12,
  });
  const { driver, namespace, revision } = fixture;
  const { agentId, configuration } = revision;
  const namespaceAddress = { name: namespace, plane: "execution" };
  const driverOptions = routedOptions({
    runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
  });
  assert.throws(
    () =>
      createKubernetesComputeDriver(driverOptions).validateHarnessAuth(
        revision.harness,
        revision.harnessAuth,
        revision.configuration,
      ),
    { message: DEDICATED_OPENCLAW_SANDBOX_REQUIRED },
  );
  // Agent save (null bindings) leaves the Installation's Sandbox Driver to deployment. Node
  // enrollment keeps the placement rule, which save also applies, satisfied.
  new KubernetesComputeDriver(driverOptions, { nodeEnrollment: {} }).validateHarnessAuth(
    revision.harness,
    { method: "planned" },
    revision.configuration,
    null,
  );
  assert.doesNotThrow(() =>
    driver.validateHarnessAuth(revision.harness, revision.harnessAuth, revision.configuration),
  );
  // A model ID may contain slashes: catalog entry `vendor/model` must satisfy `openai/vendor/model`.
  assert.doesNotThrow(() =>
    driver.validateHarnessAuth(
      revision.harness,
      revision.harnessAuth,
      admitLoggingConfiguration(createHarnessConfiguration("openclaw", "vendor/model"), "info"),
    ),
  );
  assert.throws(
    () =>
      driver.validateHarnessAuth(revision.harness, revision.harnessAuth, {
        ...revision.configuration,
        cloudWorkers: { requiredProfile: "user-selected" },
      }),
    {
      name: "ConfigurationHarnessError",
      message:
        "Configuration setting cloudWorkers.requiredProfile must be unset on Dedicated OpenClaw: Kubernetes Compute owns the dedicated-native profile.",
    },
  );
  // OpenClaw's default Agent (sole entry, or a named session store or system owner) keeps its
  // own workspace, while the Gateway, file transfer and workspace files address main.
  const withAgents = ({ defaults, ...agents }) => ({
    ...revision.configuration,
    agents: {
      ...revision.configuration.agents,
      ...agents,
      defaults: { ...revision.configuration.agents.defaults, ...defaults },
    },
  });
  const codexConfiguration = admitLoggingConfiguration(
    createHarnessConfiguration("codex", "gpt-5"),
    "info",
  );
  const codexHarness = { id: "codex", version: "1.0.0", mode: "dedicated" };
  const withCodexAgents = ({ defaults, ...agents }) => ({
    ...codexConfiguration,
    agents: {
      ...codexConfiguration.agents,
      ...agents,
      defaults: { ...codexConfiguration.agents.defaults, ...defaults },
    },
  });
  // A dedicated Codex Gateway binds only main to its Harness workspace node, so a sole
  // non-main Agent would read and write the Gateway's own empty directory (finding 969).
  for (const [harness, configure, topology] of [
    [revision.harness, withAgents, "Dedicated OpenClaw"],
    [codexHarness, withCodexAgents, "Dedicated Codex"],
  ]) {
    // Each refusal names the setting and the rule it breaks (finding 885).
    const ownerRefusal = (owner) =>
      `${topology} serves the main Agent: set agents.defaults.${owner}.agentId to main, or remove it.`;
    for (const [agents, message] of [
      [
        { entries: { helper: { workspace: "/home/node/helper" } } },
        `${topology} serves the main Agent: add agents.entries.main, or rename an entry to main.`,
      ],
      // OpenClaw's schema admits a leading underscore, but it is not a canonical id.
      [
        { ownership: "explicit", entries: { main: {}, _main: {} } },
        `${topology} rejects the Agent ID in agents.entries._main: use up to 64 letters, digits, _ or -, starting with a letter or digit.`,
      ],
      [
        {
          ownership: "explicit",
          entries: { main: {}, helper: {} },
          defaults: { sessionStore: { agentId: "helper" } },
        },
        ownerRefusal("sessionStore"),
      ],
      [
        {
          ownership: "explicit",
          entries: { main: {}, helper: {} },
          defaults: { systemAgent: { agentId: "helper" } },
        },
        ownerRefusal("systemAgent"),
      ],
    ]) {
      assert.throws(
        () => driver.validateHarnessAuth(harness, revision.harnessAuth, configure(agents)),
        (error) => error instanceof ConfigurationHarnessError && error.message === message,
        `${topology} ${JSON.stringify(agents)}`,
      );
    }
    // main in any case, and padded with spaces, as OpenClaw normalizes it, satisfies every rule.
    for (const agents of [
      {
        ownership: "explicit",
        entries: { Main: {}, helper: {} },
        defaults: { sessionStore: { agentId: "MAIN" }, systemAgent: { agentId: " main " } },
      },
      { ownership: "explicit", entries: { Main: {}, helper_2: {}, "re-viewer": {} } },
      { list: [] },
    ]) {
      assert.doesNotThrow(
        () => driver.validateHarnessAuth(harness, revision.harnessAuth, configure(agents)),
        `${topology} ${JSON.stringify(agents)}`,
      );
    }
  }
  // A stored revision re-prepared after this check reports the refusal, not a generic failure.
  let refusal;
  try {
    driver.validateHarnessAuth(
      revision.harness,
      revision.harnessAuth,
      withAgents({ entries: { helper: {} } }),
    );
  } catch (error) {
    refusal = error;
  }
  assert.deepEqual(driver.describePrepareRevisionFailure(refusal), {
    code: "KUBERNETES_CONFIGURATION_INVALID",
    stage: "prepare_revision",
    errorClass: "ConfigurationHarnessError",
    message: refusal.message,
  });
  // OpenClaw's config validation rejects retired roster shapes, and its Gateway then exits at
  // startup (EX_CONFIG 78) instead of serving, so admission refuses them up front. Embedded
  // OpenClaw and dedicated Codex run the same Gateway on the admitted document.
  const embeddedHarness = { ...revision.harness, mode: "embedded" };
  const topologies = [
    [revision.harness, withAgents],
    [embeddedHarness, withAgents],
    [codexHarness, withCodexAgents],
  ];
  // Each refusal names the setting and the rule that matched.
  const listRefusal =
    "The OpenClaw Gateway rejects agents.list: remove it and configure each Agent under agents.entries, keyed by its Agent ID.";
  const ownershipRefusal =
    'The OpenClaw Gateway accepts only "explicit" for agents.ownership: set it to "explicit", or remove it if agents.entries has at most one entry.';
  const multiRefusal =
    'The OpenClaw Gateway needs agents.ownership "explicit" for more than one agents.entries entry: set it, or keep one entry.';
  const emptyRefusal =
    'The OpenClaw Gateway needs at least one agents.entries entry when agents.ownership is "explicit": add one, or remove agents.ownership.';
  const defaultRefusal = (id) =>
    `The OpenClaw Gateway rejects agents.entries.${id}.default: remove it.`;
  const rejectedRosters = [
    [{ ownership: "explicit", entries: {} }, emptyRefusal],
    [{ ownership: "explicit" }, emptyRefusal],
    [{ entries: { main: { default: true } } }, defaultRefusal("main")],
    [{ entries: { main: { default: false } } }, defaultRefusal("main")],
    [
      { entries: { main: {}, helper: { default: true, workspace: "/home/node/helper" } } },
      defaultRefusal("helper"),
    ],
    [
      { ownership: "explicit", entries: { main: {}, helper: { default: false } } },
      defaultRefusal("helper"),
    ],
    [{ list: [{ id: "main", default: true }] }, listRefusal],
    [{ list: [], entries: { main: {} } }, listRefusal],
    [{ list: [], ownership: "explicit", entries: { main: {} } }, listRefusal],
    // The Gateway drops an empty list only beside an implicit roster, so this names the list.
    [{ list: [], ownership: "explicit" }, listRefusal],
    [{ entries: { main: {}, helper: {} } }, multiRefusal],
    [{ ownership: "shared", entries: { main: {} } }, ownershipRefusal],
    // With several broken rules, an entry's default marker is named before the ownership.
    [{ ownership: "shared", entries: { main: { default: true } } }, defaultRefusal("main")],
  ];
  for (const agents of [
    // OpenClaw reads an empty roster as `{ main: {} }` and drops an empty list beside it.
    { entries: {} },
    { list: [] },
    { list: [], entries: {} },
    { entries: { main: { workspace: "/home/node/main" } } },
    { ownership: "explicit", entries: { Main: {}, helper: { workspace: "/home/node/helper" } } },
    {
      ownership: "explicit",
      entries: { main: {}, helper: {} },
      defaults: { systemAgent: { agentId: "Main" } },
    },
  ]) {
    assert.doesNotThrow(
      () => driver.validateHarnessAuth(revision.harness, revision.harnessAuth, withAgents(agents)),
      JSON.stringify(agents),
    );
  }
  // OpenClaw's schema also rejects these, and its Gateway exits 78 on them.
  const entriesRefusal =
    "The OpenClaw Gateway requires agents.entries to be an object keyed by Agent ID.";
  const entryRefusal = (path) => `The OpenClaw Gateway requires ${path} to be an object.`;
  const idRefusal = (path) =>
    `The OpenClaw Gateway rejects the Agent ID in ${path}: use up to 64 letters, digits, _ or -, not starting with -.`;
  const duplicateRefusal = (first, second) =>
    `The OpenClaw Gateway normalizes agents.entries.${first} and agents.entries.${second} to the same Agent ID: rename one.`;
  const malformedRosters = [
    [{ entries: null }, entriesRefusal],
    [{ entries: [] }, entriesRefusal],
    [{ entries: "main" }, entriesRefusal],
    [{ entries: { main: null } }, entryRefusal("agents.entries.main")],
    [{ entries: { main: [] } }, entryRefusal("agents.entries.main")],
    [{ entries: { main: false } }, entryRefusal("agents.entries.main")],
    [
      { ownership: "explicit", entries: { main: {}, helper: null } },
      entryRefusal("agents.entries.helper"),
    ],
    [{ entries: { "main!": {} } }, idRefusal('agents.entries["main!"]')],
    // OpenClaw normalizes `main!` to main and may match it first.
    [
      {
        ownership: "explicit",
        entries: { "main!": { workspace: "/home/node/elsewhere" }, main: {} },
      },
      idRefusal('agents.entries["main!"]'),
    ],
    [{ entries: { " main": {} } }, idRefusal('agents.entries[" main"]')],
    [{ entries: { "-main": {} } }, idRefusal("agents.entries.-main")],
    [{ entries: { "a.b": {} } }, idRefusal('agents.entries["a.b"]')],
    [{ entries: { "": {} } }, idRefusal('agents.entries[""]')],
    [{ entries: { ["a".repeat(65)]: {} } }, idRefusal(`agents.entries.${"a".repeat(65)}`)],
    // A submitted key shows control and format characters as ?, quoted.
    [{ entries: { "a\u0000\u202e\u2028b": {} } }, idRefusal('agents.entries["a???b"]')],
    [{ entries: { 'a"b': null } }, entryRefusal('agents.entries["a\\"b"]')],
    [{ ownership: "explicit", entries: { main: {}, Main: {} } }, duplicateRefusal("main", "Main")],
    [
      { ownership: "explicit", entries: { main: {}, helper: {}, HELPER: {} } },
      duplicateRefusal("helper", "HELPER"),
    ],
    // OpenClaw drops trailing dashes from a key that starts with _.
    [{ ownership: "explicit", entries: { _x: {}, "_x-": {} } }, duplicateRefusal("_x", "_x-")],
    [{ ownership: "explicit", entries: { _X: {}, "_x--": {} } }, duplicateRefusal("_X", "_x--")],
  ];
  // A long submitted key shortens the path so the message keeps the 256-character cap.
  const longKey = "k.".repeat(200);
  for (const [harness, configure] of topologies) {
    for (const [configuration, message] of [
      ...[...rejectedRosters, ...malformedRosters].map(([agents, message]) => [
        configure(agents),
        message,
      ]),
      [{ ...configure({}), agents: null }, "The OpenClaw Gateway requires agents to be an object."],
      [{ ...configure({}), agents: [] }, "The OpenClaw Gateway requires agents to be an object."],
    ]) {
      assert.throws(
        () => driver.validateHarnessAuth(harness, apiKeyAuth, configuration),
        (error) => error instanceof ConfigurationHarnessError && error.message === message,
        `${harness.mode} ${harness.id} ${JSON.stringify(configuration.agents)}`,
      );
    }
    assert.throws(
      () =>
        driver.validateHarnessAuth(harness, apiKeyAuth, configure({ entries: { [longKey]: {} } })),
      (error) =>
        error instanceof ConfigurationHarnessError &&
        Array.from(error.message).length === 256 &&
        error.message.startsWith(
          'The OpenClaw Gateway rejects the Agent ID in agents.entries["k.k.',
        ) &&
        error.message.endsWith("…: use up to 64 letters, digits, _ or -, not starting with -."),
      `${harness.mode} ${harness.id} long key`,
    );
  }
  // Only dedicated execution serves main; embedded OpenClaw keeps any valid roster and follows
  // its Gateway's sole default Agent for workspace files.
  for (const agents of [
    { entries: { helper: {} } },
    { list: [] },
    { ownership: "explicit", entries: { helper: {}, reviewer: {} } },
    { entries: { _helper: {} } },
    { entries: { "9lives": {} } },
    { entries: { ["a".repeat(64)]: {} } },
    { ownership: "explicit", entries: { Main: {}, helper_2: {}, "re-viewer": {} } },
    { ownership: "explicit", entries: { x: {}, "x-": {}, _x: {}, "_-x": {} } },
  ]) {
    assert.doesNotThrow(
      () => driver.validateHarnessAuth(embeddedHarness, apiKeyAuth, withAgents(agents)),
      JSON.stringify(agents),
    );
  }
  const ownership = { namespaceId: tenant.id, agentId };
  const nativeInference = {
    models: {
      providers: {
        openai: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: { source: "env", provider: "model", id: "OPENAI_API_KEY" },
          models: [
            {
              baseUrl: "https://api.openai.com/v1",
              id: "gpt-5",
              name: "gpt-5",
              api: "openai-responses",
              contextWindow: 128000,
              maxTokens: 8192,
              reasoning: true,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    },
    secrets: { providers: { model: { source: "env", allowlist: ["OPENAI_API_KEY"] } } },
  };
  const deviceId = "a".repeat(64);
  const gatewayDeployment = driver.deployment({
    name: "gateway-native-worker",
    ownership,
    namespace: namespaceAddress,
    images: { runtime: "gateway:local", workspaceSetup: driver.options.images.gateway },
    serviceAccountName: "gateway-native-worker",
    program: { kind: "gateway" },
    environment: {},
    loggingLevel: "info",
    configuration: driver.gatewayConfiguration(revision, deviceId, namespaceAddress),
  });
  assertExecStringsWithinBudget([gatewayDeployment]);
  const gateway = gatewayDeployment.spec.template.spec.containers[0];
  assert.ok(gateway);
  assert.deepEqual(gateway.readinessProbe, {
    httpGet: { path: "/readyz", port: "plugin-status" },
    periodSeconds: 2,
  });
  await fixture.prepare();
  fixture.markReady(fixture.gatewayName);
  await fixture.prepare();
  const { command, environment } = provisions[0].requirements;
  assert.ok(command.every((argument) => Buffer.byteLength(argument) <= EXEC_STRING_BUDGET));
  const workerProgram = containerProgram({ args: command.slice(command.lastIndexOf("-e") + 1) });
  assert.equal(
    gateway.env.some(({ name }) => name === "OPENAI_API_KEY"),
    false,
  );
  // The Sandbox installs the approved placeholder after Compute hands it the requirements.
  assert.equal(
    environment.some(({ name }) => name === "OPENAI_API_KEY"),
    false,
  );
  assert.equal(workerProgram.includes('"runtime-server"'), false);
  assert.equal(workerProgram.includes('"connect"'), true);
  assert.equal(workerProgram.includes('"--ephemeral"'), true);
  assert.equal(workerProgram.includes('"--target-file"'), true);
  assert.equal(workerProgram.includes('"--pair-if-needed"'), false);
  assert.equal(workerProgram.includes('"--session-host"'), false);
  assert.equal(
    workerProgram.includes("writeFileSync(connectTargetPath, target, { mode: 0o600 })"),
    true,
  );
  assert.equal(
    environment.find(({ name }) => name === "TMPDIR")?.value,
    "/tmp/openclaw-native-worker",
  );
  assert.equal(
    environment.find(({ name }) => name === "NODE_COMPILE_CACHE")?.value,
    "/home/node/.openclaw-node/.cache/node-compile",
  );
  assert.equal(workerProgram.includes("chmodSync(temporary, 0o700)"), true);
  assert.equal(workerProgram.includes("initializeRuntimeAssets();"), true);
  assert.equal(workerProgram.includes("OPENCLAW_BUNDLED_SKILLS_DIR"), true);
  assert.equal(workerProgram.includes('publishImageTree("/app/custodian-skills"'), true);
  assert.equal(
    environment.find(({ name }) => name === "OPENCLAW_NATIVE_WORKER_CAPACITY")?.value,
    "12",
    "the dedicated native node must receive its configured session capacity.",
  );
  assert.equal(
    gateway.env.find(({ name }) => name === "OPENCLAW_NATIVE_WORKER_PROFILE")?.value,
    "dedicated-native",
  );
  assert.equal(
    gateway.env.find(({ name }) => name === "OPENCLAW_WORKSPACE_NODE_ID")?.value,
    deviceId,
  );
  assert.deepEqual(
    JSON.parse(environment.find(({ name }) => name === "OPENCLAW_NATIVE_INFERENCE_CONFIG").value),
    nativeInference,
  );

  // Execute the production launcher with the admitted worker identity and the
  // candidate image's source identity; native image tests qualify its binary.
  const runtimeOptions = {
    baseConfig: configuration,
    files: [["/etc/openclaw-managed/openclaw.json", JSON.stringify(configuration)]],
    env: {
      OPENCLAW_GATEWAY_PORT: "8080",
      OPENCLAW_NATIVE_WORKER_PROFILE: "dedicated-native",
      OPENCLAW_STATE_DIR: "/home/node/.openclaw",
      OPENCLAW_WORKSPACE_NODE_ID: deviceId,
    },
  };
  const { files, calls, sandbox } = await runOpenClawRuntimeHelper(undefined, [], runtimeOptions);
  assert.equal(
    calls.some(({ args }) => args?.[1] === "gateway"),
    true,
  );
  const effectiveConfiguration = JSON.parse(files.get("/home/node/.openclaw/openclaw.json"));
  assert.equal(effectiveConfiguration.cloudWorkers.requiredProfile, "dedicated-native");
  assert.deepEqual(effectiveConfiguration.cloudWorkers.profiles["dedicated-native"], {
    provider: "device",
    settings: { device: deviceId, inference: "worker" },
  });
  // Restart against the writable configuration: reuse only the exact admitted worker profile.
  const restartOptions = { ...runtimeOptions, env: { ...sandbox.process.env }, files };
  const restarted = await runOpenClawRuntimeHelper(undefined, [], restartOptions);
  assert.equal(
    restarted.calls.some(({ args }) => args?.[1] === "gateway"),
    true,
  );

  effectiveConfiguration.cloudWorkers.profiles["dedicated-native"].settings.device = "b".repeat(64);
  const conflictingFiles = new Map(restarted.files);
  conflictingFiles.set(
    "/home/node/.openclaw/openclaw.json",
    JSON.stringify(effectiveConfiguration),
  );
  const conflictingCalls = [];
  await assert.rejects(
    runOpenClawRuntimeHelper(undefined, [], {
      ...restartOptions,
      files: conflictingFiles,
      calls: conflictingCalls,
    }),
    /worker profile conflicts with admitted configuration/u,
  );
  assert.equal(
    conflictingCalls.some(({ args }) => args?.[1] === "gateway"),
    false,
  );
});

test(
  "account-token authentication grants only the exact Codex revision outbound HTTPS",
  checkExactAccountTokenEgress,
);

test(
  "worker logs identify the policy allowing direct public egress from a channel Gateway",
  checkChannelPolicyDiagnostic,
);

test("native channel settings require readable Credential Source bindings", async () => {
  const driver = new KubernetesComputeDriver(
    teamsOptions({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        channelEgress: channelEgressOptions,
      },
    }),
    { nodeEnrollment: {}, channelDrivers: createChannelProviders() },
  );
  const agentId = "agent-a";
  const revision = {
    id: "revision-a-1",
    namespaceId: tenant.id,
    agentId,
    development: true,
    revision: 1,
    configurationId: "cfg_00000000-0000-4000-8000-000000000001",
    configurationKind: "agent",
    configurationGeneration: 1,
    harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
    harnessAuth: apiKeyAuth,
    credentialSources: [startupSource],
    compute: { id: driver.id, implementation: driver.implementation },
    servicePrincipalId: "service-principal-agent-a",
    createdAt: tenant.createdAt,
  };
  revision.configuration = createHarnessConfiguration("codex", "gpt-5");
  admitRevisionHarness(driver, revision);
  const secretBindings = Object.freeze({
    SLACK_APP_TOKEN: {
      source: {
        kind: "credential_source",
        namespaceId: tenant.id,
        id: "cs_00000000-0000-4000-8000-000000000001",
      },
      delivery: { type: "env" },
    },
    SLACK_BOT_TOKEN: {
      source: {
        kind: "credential_source",
        namespaceId: tenant.id,
        id: "cs_00000000-0000-4000-8000-000000000002",
      },
      delivery: { type: "env" },
    },
  });

  // Real Gateway/Harness projection and revocation run in the credentialed
  // Kubernetes workflow. This case checks credential-reference admission only.
  // Installation callback routing must be refused at deploy admission, before
  // a dedicated redeploy can stop its working predecessor. Draft save still works.
  const callbackOptions = structuredClone(driver.options);
  delete callbackOptions.gatewayRouting.public;
  const withoutCallback = new KubernetesComputeDriver(callbackOptions, {
    nodeEnrollment: {},
    channelDrivers: createChannelProviders(),
  });
  const appId = "00000000-0000-4000-8000-0000000000aa";
  const teamsConfiguration = {
    agents: { defaults: { model: "codex/gpt-5" } },
    channels: {
      msteams: { enabled: true, authType: "secret", appId, tenantId: appId },
    },
  };
  assert.doesNotThrow(() =>
    withoutCallback.validateHarnessAuth(
      revision.harness,
      revision.harnessAuth,
      teamsConfiguration,
      null,
    ),
  );
  assert.throws(
    () =>
      withoutCallback.validateHarnessAuth(
        revision.harness,
        revision.harnessAuth,
        teamsConfiguration,
        secretBindings,
      ),
    /requires a public Gateway domain with purpose channels/,
  );

  const oneTeamsBot = "must not be set: OCE serves one Teams bot, configured on channels.msteams";
  const appPasswordOnly = "must not be set: OCE checks the app password";
  for (const msteams of [
    { enabled: true },
    { webhook: {} },
    { webhook: { path: "/api/messages" } },
    { appId, tenantId: appId.toUpperCase(), cloud: "Public", legacyWebhook: false },
    // Native access can use wildcards and group conversations, even though the
    // Console edits one Team and requires Entra IDs for people.
    {
      allowFrom: [`msteams:user:${appId}`],
      groupAllowFrom: ["19:chat@thread.v2", "teams:conversation:19:legacy@thread.skype"],
      teams: {
        "*": { channels: { "*": {} } },
        [appId]: { channels: { "19:general@thread.tacv2": {} } },
      },
    },
  ]) {
    driver.validateHarnessAuth(
      revision.harness,
      revision.harnessAuth,
      {
        ...teamsConfiguration,
        channels: { msteams: { authType: "secret", appId, tenantId: appId, ...msteams } },
      },
      secretBindings,
    );
  }
  // Only Microsoft's public cloud, the one rewritten callback path and IDs the Teams Channel
  // Driver can read as written are served, so Configuration save refuses the rest where it is
  // written, before any deployment.
  for (const [msteams, setting, requirement] of [
    [{ webhook: { path: "/custom-callback" } }, "webhook.path", "must be /api/messages"],
    [{ webhook: "/api/messages" }, "webhook.path", "must be /api/messages"],
    [{ legacyWebhook: true }, "legacyWebhook", "must be false"],
    [{ cloud: "USGov" }, "cloud", "must be Public"],
    [{ appId: "${TEAMS_APP_ID}" }, "appId", "must be a literal GUID"],
    [{ appId: undefined }, "appId", "must be a literal GUID"],
    [{ tenantId: `${appId} ` }, "tenantId", "must be a literal GUID"],
    [{ tenantId: undefined }, "tenantId", "must be a literal GUID"],
    // An account's callback path or access policy would apply unseen: the native runtime
    // merges accounts.default over these settings and serves a named account at another path.
    [{ accounts: { default: { webhook: { path: "/other" } } } }, "accounts", oneTeamsBot],
    [{ defaultAccount: "second" }, "defaultAccount", oneTeamsBot],
    // Federated settings make the native plugin authenticate without the app password that OCC
    // checks, and a service URL selects another cloud's Bot Connector.
    [{ authType: "federated" }, "authType", "must be secret"],
    // Without the setting the native plugin reads MSTEAMS_AUTH_TYPE from the Gateway's
    // environment, where a bound credential could select federated authentication.
    [{ authType: undefined }, "authType", "must be secret"],
    [{ certificatePath: "/tmp/cert.pem" }, "certificatePath", appPasswordOnly],
    [{ useManagedIdentity: true }, "useManagedIdentity", appPasswordOnly],
    [{ managedIdentityClientId: appId }, "managedIdentityClientId", appPasswordOnly],
    [
      { serviceUrl: "https://smba.infra.gov.teams.microsoft.us/gcc/" },
      "serviceUrl",
      "must be on smba.trafficmanager.net",
    ],
    // A reference in an access list resolves only in the Gateway, where it could admit anyone.
    [{ allowFrom: ["${TEAMS_USERS}"] }, "allowFrom", "must use literal Entra object IDs or *"],
    [
      { groupAllowFrom: ["$TEAMS_USERS"] },
      "groupAllowFrom",
      "must use literal Entra object IDs, group conversation IDs or *",
    ],
    [{ teams: { "${TEAM}": { channels: {} } } }, "teams", "must use literal IDs"],
    [{ teams: ["${TEAM}"] }, "teams", "must use literal IDs"],
    [{ teams: { [appId]: { channels: ["${CHANNEL}"] } } }, "teams", "must use literal IDs"],
    [
      { teams: { [appId]: { channels: { "19:${CHANNEL}@thread.tacv2": {} } } } },
      "teams",
      "must use literal IDs",
    ],
  ]) {
    assert.throws(
      () =>
        driver.validateConfiguration({
          ...teamsConfiguration,
          channels: { msteams: { authType: "secret", appId, tenantId: appId, ...msteams } },
        }),
      { message: `Configuration setting channels.msteams.${setting} ${requirement}.` },
    );
  }
  driver.validateConfiguration({
    ...teamsConfiguration,
    channels: {
      msteams: {
        serviceUrl: "https://smba.trafficmanager.net/amer/",
        authType: "secret",
        appId,
        tenantId: appId,
      },
    },
  });
  await assert.rejects(
    withoutCallback.prepareRevision({
      ...revision,
      configuration: {
        agents: { defaults: { model: "codex/gpt-5" } },
        channels: { discord: { enabled: true } },
        logging: {
          level: "info",
          consoleLevel: "info",
          consoleStyle: "json",
        },
        diagnostics: { otel: { logs: false } },
      },
    }),
    {
      message: unsupportedChannelRefusal(
        "channels.discord",
        driver.channelDrivers.map(({ provider }) => provider),
      ),
    },
  );

  const slackToken = (botToken) => ({
    agents: { defaults: { model: "codex/gpt-5" } },
    channels: {
      slack: {
        appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
        botToken,
      },
    },
  });
  const appBinding = { SLACK_APP_TOKEN: secretBindings.SLACK_APP_TOKEN };

  assert.throws(
    () =>
      driver.validateHarnessAuth(
        revision.harness,
        revision.harnessAuth,
        slackToken({ source: "env", provider: "default", id: "SLACK_BOT_TOKEN" }),
        { ...appBinding },
      ),
    // A row stored before Configuration save checked it: admission names the setting and the
    // missing binding, as save does.
    {
      name: "ConfigurationHarnessError",
      message: unboundReferenceRefusal("channels.slack.botToken", "SLACK_BOT_TOKEN"),
    },
  );
  // Agent save passes null bindings: OCC's Configuration save runs the channel binding rule.
  driver.validateHarnessAuth(
    revision.harness,
    revision.harnessAuth,
    slackToken({ source: "env", provider: "default", id: "SLACK_BOT_TOKEN" }),
    null,
  );
  // A binding name is an own key (an inherited one such as "constructor" binds nothing), and an
  // env SecretRef id that is not a plain name, or is longer than 32 characters, is quoted and
  // shortened, so the message keeps its 256-character cap.
  const unboundId = `constructor ${"x".repeat(300)}`;
  for (const [id, shown] of [
    ["constructor", "constructor"],
    [unboundId, `"constructor ${"x".repeat(19)}…"`],
    ["slack-bot", '"slack-bot"'],
    ["SLACK_BOT_TOKEN_FOR_THE_WORKSPACE_ACCOUNT", '"SLACK_BOT_TOKEN_FOR_THE_WORKSPA…"'],
  ]) {
    const values = {
      agents: { defaults: { model: "codex/gpt-5" } },
      channels: {
        slack: { accounts: { ops: { botToken: { source: "env", provider: "default", id } } } },
      },
    };
    driver.validateHarnessAuth(revision.harness, revision.harnessAuth, values, null);
    assert.throws(
      () => driver.validateHarnessAuth(revision.harness, revision.harnessAuth, values, {}),
      (error) => {
        assert.equal(error.name, "ConfigurationHarnessError");
        // A long name shortens the setting path to fit the cap.
        assert.match(error.message, /^Configuration setting channels\.slack\.accounts/);
        assert.ok(
          error.message.endsWith(
            ` references ${shown} without a Credential Source binding: bind ${shown} to a Credential Source in secretBindings, or remove the reference.`,
          ),
          error.message,
        );
        assert.ok(error.message.length <= 256, error.message);
        return true;
      },
    );
  }
  // Admission reads a string as the runtime substitutes it (finding 2475): a reference anywhere
  // in the text, or with a `:-fallback`, still needs a binding, since the fallback would replace
  // the unset name. The `$${NAME}` escape is literal text.
  // In a secret-input field such as botToken, a whole `$NAME` is an environment SecretRef too
  // (finding 2476).
  for (const botToken of [
    "xoxb-${SLACK_BOT_TOKEN}",
    "${SLACK_BOT_TOKEN:-}",
    "${SLACK_APP_TOKEN}${SLACK_BOT_TOKEN:-xoxb-fallback}",
    " $SLACK_BOT_TOKEN ",
  ]) {
    assert.throws(
      () =>
        driver.validateHarnessAuth(
          revision.harness,
          revision.harnessAuth,
          slackToken(botToken),
          appBinding,
        ),
      {
        name: "ConfigurationHarnessError",
        message: unboundReferenceRefusal("channels.slack.botToken", "SLACK_BOT_TOKEN"),
      },
      botToken,
    );
  }
  for (const botToken of ["xoxb-$${SLACK_BOT_TOKEN}", "$SLACK_APP_TOKEN"]) {
    driver.validateHarnessAuth(
      revision.harness,
      revision.harnessAuth,
      slackToken(botToken),
      appBinding,
    );
  }
  // A `${` the runtime does not substitute would reach Slack as written: a secret-input field
  // refuses it whatever the bindings hold (finding 2477). That text may be the token itself, so
  // the message shows it only as a plain `${name}`, or only the name of `${NAME-text}`; the
  // message is also the deployment diagnostic.
  const token = "xoxb-1234567890-0987654321-AbCdEfGhIjKl";
  const tokenForm = unsubstitutedReferenceRefusal("channels.slack.botToken");
  for (const [botToken, message] of [
    ["${slack_bot}", unsubstitutedReferenceRefusal("channels.slack.botToken", "${slack_bot}")],
    [
      "${SLACK_BOT_TOKEN-xoxb-fallback}",
      unsubstitutedFallbackRefusal("channels.slack.botToken", "SLACK_BOT_TOKEN"),
    ],
    [`\${${token}}`, tokenForm],
    [`\${${token}`, tokenForm],
    // An identifier-shaped token: only a lowercase name is shown (finding 2485).
    ["${Zr9kq2LmP4xT7vB1nW3c}", tokenForm],
    ["${Zr9kq2LmP4xT7vB1n1234567890}", tokenForm],
  ]) {
    assert.throws(
      () =>
        driver.validateHarnessAuth(revision.harness, revision.harnessAuth, slackToken(botToken), {
          ...appBinding,
          slack_bot: secretBindings.SLACK_BOT_TOKEN,
          SLACK_BOT_TOKEN: secretBindings.SLACK_BOT_TOKEN,
        }),
      (error) => {
        assert.equal(error.name, "ConfigurationHarnessError");
        assert.equal(error.message, message, botToken);
        assert.equal(error.message.includes("1234567890"), false, botToken);
        return true;
      },
    );
  }
  // Named Slack accounts have the same secret-input fields, nested `relay.authToken` included.
  const slackAccount = (account) => ({
    agents: { defaults: { model: "codex/gpt-5" } },
    channels: { slack: { accounts: { ops: account } } },
  });
  assert.throws(
    () =>
      driver.validateHarnessAuth(
        revision.harness,
        revision.harnessAuth,
        slackAccount({ botToken: "$OPS_BOT" }),
        {},
      ),
    {
      name: "ConfigurationHarnessError",
      message: unboundReferenceRefusal("channels.slack.accounts.ops.botToken", "OPS_BOT"),
    },
  );
  assert.throws(
    () =>
      driver.validateHarnessAuth(
        revision.harness,
        revision.harnessAuth,
        slackAccount({ relay: { authToken: "${relay}" } }),
        {},
      ),
    {
      name: "ConfigurationHarnessError",
      message: unsubstitutedReferenceRefusal(
        "channels.slack.accounts.ops.relay.authToken",
        "${relay}",
      ),
    },
  );
  // Admission refuses a Slack token SecretRef the Slack Channel Driver cannot read, as save does
  // (finding 2514).
  assert.throws(
    () =>
      driver.validateHarnessAuth(
        revision.harness,
        revision.harnessAuth,
        slackAccount({ botToken: { source: "file", provider: "default", id: "/run/slack/bot" } }),
        {},
      ),
    {
      name: "ConfigurationHarnessError",
      message: unreadableSlackTokenRefusal("channels.slack.accounts.ops.botToken", "secretRef"),
    },
  );
  // Outside a secret-input field the runtime keeps `$NAME` and other `${` text as written, and a
  // `:-fallback` fills an unset name, so none of them needs a binding.
  for (const name of ["$OPS", "${x}", "${OPS_NAME:-ops}"]) {
    driver.validateHarnessAuth(revision.harness, revision.harnessAuth, slackAccount({ name }), {});
  }
});

test(
  "Kubernetes prepared native withdrawal rereads the ready Gateway and Harness",
  checkPreparedNativeRuntimeReadback,
);

test(
  "Kubernetes runtime diagnostics read exact private Pod status without native sends",
  checkPrivateRuntimeDiagnostics,
);

test(
  "Kubernetes runtime diagnostics reject missing timestamps and raced Pod readbacks",
  checkRuntimeDiagnosticTimestampsAndPodRace,
);

// f1103: a deleted Gateway Pod's replacement is Pending with no IP while the
// Deployment still counts the old one ready. The apiserver refuses to proxy to
// it (400 "address not allowed"), so the readback must not try.
test(
  "Kubernetes status readback skips a replacement Pod that is not Running with an IP",
  checkRuntimeStatusReplacementPod,
);

test(
  "runtime diagnostics proxy ingress remains available without enabled plugins",
  checkDiagnosticsIngressWithoutPlugins,
);

test(
  "Kubernetes cached runtime failure evidence is native-only and readiness-passive",
  checkCachedRuntimeFailureObservation,
);

// A provider-fenced Harness admits only its Gateway's transport: the status proxy policy
// selects ordinary Pods and the provider's fence denies the API server. No Pod proxy read can
// answer, so Compute sends none to the Harness and keeps reading the Gateway (bughunt F4).
test(
  "Kubernetes status readback skips provider-fenced Harness Pods",
  checkProviderFencedRuntimeStatus,
);

async function exerciseEmbeddedReplacement(scenario) {
  const { providerId, model, environmentName, api, baseUrl, predecessorManagedMode } = scenario;
  const modelRef = `${providerId}/${model}`;
  const driver = createKubernetesComputeDriver(
    routedOptions({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
      },
      servicePrincipalCredentials: {
        mode: "projectedServiceAccountToken",
        audience: "openclaw-controller",
        expirationSeconds: 900,
      },
    }),
  );
  const namespace = kubernetesNamespaceName(tenant.id);
  const agentId = "agent-embedded-recovery";
  const suffix = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
  const base = {
    namespaceId: tenant.id,
    agentId,
    configurationId: "cfg_00000000-0000-4000-8000-000000000077",
    configurationKind: "agent",
    configurationGeneration: 1,
    gatewayManagedMode: true,
    harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
    harnessAuth: embeddedAuth,
    credentialSources: [startupSource],
    compute: { id: driver.id, implementation: driver.implementation },
    servicePrincipalId: "service-principal-embedded-recovery",
    createdAt: tenant.createdAt,
  };
  const gatewaySettings = () => ({
    logging: {
      level: "info",
      consoleLevel: "info",
      consoleStyle: "json",
    },
    diagnostics: { otel: { logs: false } },
    gateway: {
      trustedProxies: ["10.42.0.0/16"],
      allowRealIpFallback: true,
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-occ-identity",
          allowUsers: ["occ-workspace-files"],
        },
        identityScopes: { "occ-workspace-files": ["operator.admin"] },
      },
    },
  });
  const oldRevision = {
    ...base,
    id: "revision-embedded-recovery-bad",
    revision: 7,
    gatewayManagedMode: predecessorManagedMode,
    configuration: {
      agents: { defaults: { model: modelRef } },
      ...gatewaySettings(),
    },
  };
  const replacement = {
    ...base,
    id: "revision-embedded-recovery-restored",
    revision: 8,
    configuration: {
      agents: {
        defaults: {
          model: modelRef,
          models: { [modelRef]: { alias: "Selected model", params: { temperature: 0.2 } } },
        },
      },
      models: {
        providers: {
          [providerId]: {
            baseUrl,
            api,
            apiKey: `\${${environmentName}}`,
            models: [{ id: model, name: "Selected model", contextWindow: 128000, maxTokens: 8192 }],
          },
        },
      },
      channels: { slack: { enabled: false, botToken: "${SLACK_BOT_TOKEN}" } },
      ...gatewaySettings(),
    },
  };
  // Snapshot the declared provider before the driver can mutate the revision.
  const { apiKey: _alias, ...expectedProvider } = structuredClone(
    replacement.configuration.models.providers[providerId],
  );
  const tenantOwnership = { namespaceId: tenant.id };
  const gatewayOwnership = { namespaceId: tenant.id, agentId };
  const agentOwnership = {
    namespaceId: tenant.id,
    agentId,
    servicePrincipalId: replacement.servicePrincipalId,
  };
  const gatewayName = `gateway-${suffix}`;
  const agentName = `agent-${suffix}`;
  const { objects, key, save, patches, readyDeployments, clients } =
    createEmbeddedReplacementKubernetesFixture(tenant.id, gatewayName);
  const gatewayDeploymentKey = key("Deployment", gatewayName);

  save({
    ...driver.manifest("v1", "Namespace", namespace, tenantOwnership),
    status: { phase: "Active" },
  });
  for (const policy of driver.networkPolicies(tenantOwnership, {
    name: namespace,
    plane: "execution",
  })) {
    save(policy);
  }
  save({
    ...driver.manifest("v1", "ServiceAccount", agentName, agentOwnership, {
      name: namespace,
      plane: "execution",
    }),
    automountServiceAccountToken: false,
  });
  const predecessorConfiguration = driver.gatewayConfiguration(oldRevision);
  const predecessorDeployment = driver.deployment({
    name: gatewayName,
    ownership: gatewayOwnership,
    namespace: { name: namespace, plane: "execution" },
    images: {
      runtime: "openclaw-enterprise/gateway-fixture:local",
      workspaceSetup: driver.options.images.gateway,
    },
    serviceAccountName: agentName,
    program: { kind: "gateway" },
    environment: {},
    loggingLevel: predecessorConfiguration.loggingLevel,
    configuration: predecessorConfiguration,
    embedded: true,
    workloadServicePrincipalId: oldRevision.servicePrincipalId,
    harnessAuth: driver.harnessAuthForRevision(oldRevision, authContext(oldRevision), {
      name: kubernetesNamespaceName(tenant.id),
      plane: "control",
    }),
  });
  save({
    ...predecessorDeployment,
    metadata: { ...predecessorDeployment.metadata, generation: 2 },
    status: { observedGeneration: 2, readyReplicas: 0 },
  });
  const gatewayService = driver.service(
    gatewayName,
    gatewayOwnership,
    { name: namespace, plane: "execution" },
    {
      "app.kubernetes.io/name": gatewayName,
    },
  );
  gatewayService.metadata.uid = `${gatewayName}-uid`;
  save(gatewayService);
  const activeRoute = driver.gatewayRoute(
    oldRevision,
    gatewayOwnership,
    { name: namespace, plane: "execution" },
    gatewayService,
  );
  activeRoute.metadata.uid = "route-uid";
  activeRoute.metadata.resourceVersion = "1";
  save(activeRoute);
  const predecessor = structuredClone(objects.get(gatewayDeploymentKey));

  driver.apiClients = Promise.resolve(clients);

  admitRevisionHarness(driver, oldRevision);
  admitRevisionHarness(driver, replacement);
  const expected = { namespaceId: tenant.id, agentId, revisionId: replacement.id };
  assert.equal(driver.requiresStoppedPredecessors(replacement), false);
  assert.deepEqual(await driver.prepareRevision(replacement, authContext(replacement)), {
    ...expected,
    ready: true,
  });
  assert.deepEqual(objects.get(gatewayDeploymentKey), predecessor);
  assert.deepEqual(objects.get(key("HTTPRoute", gatewayName)), activeRoute);
  assert.equal(
    patches.some(({ kind }) => kind === "Deployment"),
    false,
  );

  // The served predecessor's own per-revision copies (its model key and rendered
  // configuration) exist until something retires them.
  const revisionArtifacts = (target) => [
    key("Secret", `gateway-secrets-${suffix}-${digest(target.id)}`),
    key("ConfigMap", `${gatewayName}-rev-${digest(target.id)}`),
  ];
  const execution = { name: namespace, plane: "execution" };
  for (const [kind, name, ownership] of [
    [
      "Secret",
      `gateway-secrets-${suffix}-${digest(oldRevision.id)}`,
      { ...agentOwnership, revisionId: oldRevision.id },
    ],
    ["ConfigMap", `${gatewayName}-rev-${digest(oldRevision.id)}`, gatewayOwnership],
  ]) {
    const seeded = driver.manifest("v1", kind, name, ownership, execution);
    seeded.metadata.uid = `${name}-uid`;
    save(seeded);
  }
  for (const artifact of revisionArtifacts(oldRevision)) {
    assert.ok(objects.has(artifact), `${artifact} is seeded for the served predecessor`);
  }

  // The guarded activation replaces the shared workload before model authentication
  // succeeds. Its failing startup may leave the Agent unavailable until redeploy.
  await assert.rejects(
    driver.activateRevision(replacement, authContext(replacement)),
    /gateway is not ready/i,
  );
  // The Recreate Gateway no longer runs the predecessor, and a failed activation
  // never reaches worker retirement, so its copies go with the re-render.
  for (const artifact of revisionArtifacts(oldRevision)) {
    assert.equal(objects.has(artifact), false, `${artifact} is removed once replaced`);
  }
  for (const artifact of revisionArtifacts(replacement)) {
    assert.ok(objects.has(artifact), `${artifact} is kept for the activating revision`);
  }
  const replaced = structuredClone(objects.get(gatewayDeploymentKey));
  assert.equal(replaced.metadata.annotations["openclaw.dev/agent-revision-id"], replacement.id);
  assert.equal(replaced.spec.strategy.type, "Recreate");
  for (const [deployment, managed] of [
    [predecessor, predecessorManagedMode],
    [replaced, true],
  ]) {
    const container = deployment.spec.template.spec.containers[0];
    assert.equal(
      containerProgram(container).includes('"OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS":"1"'),
      managed,
    );
    if (!managed) {
      assert.equal(
        container.env.find(({ name }) => name === "OPENCLAW_CONFIG_PATH").value,
        "/home/node/.openclaw/openclaw.json",
      );
    }
  }
  assert.deepEqual(
    [...objects.values()]
      .filter(({ kind }) => kind === "Deployment")
      .map(({ metadata }) => metadata.name),
    [gatewayName],
    "embedded authentication runs only inside the shared gateway",
  );
  assert.equal(
    objects.get(key("PersistentVolumeClaim", driver.gatewayPrivateStateClaimName(agentId)))
      ?.metadata.annotations["openclaw.dev/agent-id"],
    agentId,
  );
  const gatewayEnvironment = Object.fromEntries(
    replaced.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry]),
  );
  assert.equal(gatewayEnvironment.OPENCLAW_HARNESS_MODEL.value, modelRef);
  assert.equal(gatewayEnvironment.OPENCLAW_HARNESS_PROVIDER.value, providerId);
  assert.equal(gatewayEnvironment.OPENCLAW_HARNESS_CREDENTIAL_ENV.value, environmentName);
  const otherEnvironment = providerId === "openai" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  assert.equal(gatewayEnvironment[otherEnvironment], undefined);
  assert.deepEqual(gatewayEnvironment[environmentName].valueFrom.secretKeyRef, {
    name: `gateway-secrets-${digest(agentId)}-${digest(replacement.id)}`,
    key: environmentName,
    optional: false,
  });
  const probeConfiguration = JSON.parse(gatewayEnvironment.OPENCLAW_HARNESS_PROBE_CONFIG.value);
  assert.equal(probeConfiguration.agents.defaults.model, modelRef);
  assert.deepEqual(probeConfiguration.agents.defaults.models, {
    [modelRef]: {
      alias: "Selected model",
      params: { temperature: 0.2 },
      agentRuntime: { id: "openclaw" },
    },
  });
  assert.deepEqual(probeConfiguration.models.providers[providerId], expectedProvider);
  for (const section of ["gateway", "channels", "plugins", "auth", "env", "secrets"]) {
    assert.equal(
      probeConfiguration[section],
      undefined,
      `${section} must not reach native validation`,
    );
  }
  const egressWrite = patches.findIndex(
    ({ kind, name }) => kind === "NetworkPolicy" && name === `allow-agent-runtime-${suffix}`,
  );
  const gatewayWrite = patches.findIndex(
    ({ kind, name }) => kind === "Deployment" && name === gatewayName,
  );
  assert.ok(egressWrite >= 0 && egressWrite < gatewayWrite);

  // Readiness reconciliation can reapply the Deployment. The stored replacement
  // must stay unchanged through retries, activation, and stale activation refusal.
  assert.deepEqual(await driver.prepareRevision(replacement, authContext(replacement)), {
    ...expected,
    ready: false,
  });
  assert.deepStrictEqual(objects.get(gatewayDeploymentKey), replaced);
  await assert.rejects(
    driver.activateRevision(replacement, authContext(replacement)),
    /gateway is not ready/i,
  );
  assert.deepStrictEqual(objects.get(gatewayDeploymentKey), replaced);

  readyDeployments.add(gatewayName);
  assert.equal((await driver.prepareRevision(replacement, authContext(replacement))).ready, true);
  assert.deepStrictEqual(objects.get(gatewayDeploymentKey), replaced);
  await driver.activateRevision(replacement, authContext(replacement));
  assert.deepStrictEqual(objects.get(gatewayDeploymentKey), replaced);
  await assert.rejects(
    driver.activateRevision(oldRevision, authContext(oldRevision)),
    /stale AgentRevision gateway activation/i,
  );
  assert.deepStrictEqual(objects.get(gatewayDeploymentKey), replaced);

  const initial = {
    ...replacement,
    id: "initial-embedded-revision",
    agentId: "initial-embedded-agent",
    revision: 1,
  };
  assert.equal((await driver.prepareRevision(initial, authContext(initial))).ready, false);
  const initialGateway = objects.get(key("Deployment", `gateway-${digest(initial.agentId)}`));
  assert.ok(initialGateway);
  const initialContainer = initialGateway.spec.template.spec.containers[0];
  const replacementContainer = replaced.spec.template.spec.containers[0];
  assert.deepEqual(initialContainer.command, replacementContainer.command);
  const initialProbe = initialContainer.env.find(
    ({ name }) => name === "OPENCLAW_HARNESS_PROBE_CONFIG",
  )?.value;
  assert.ok(initialProbe);
  assert.deepEqual(
    JSON.parse(initialProbe),
    probeConfiguration,
    "initial and replacement gateways validate the same model configuration",
  );
}

test("embedded replacement cuts over an unready shared gateway and waits for actual startup readiness", async (t) => {
  for (const scenario of [
    {
      providerId: "openai",
      model: "gpt-5",
      environmentName: "OPENAI_API_KEY",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      predecessorManagedMode: false,
    },
    {
      providerId: "anthropic",
      model: "claude-sonnet-4-5",
      environmentName: "ANTHROPIC_API_KEY",
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      predecessorManagedMode: true,
    },
  ]) {
    await t.test(scenario.providerId, () => exerciseEmbeddedReplacement(scenario));
  }
});

test(
  "Anthropic API-key admission binds every embedded model to the canonical credential",
  bindAnthropicModelCredentials,
);

test(
  "a Preset header name that waits on a variable is checked once filled",
  validateFilledPresetHeaderNames,
);

test(
  "every model selection uses the Harness binding's provider (finding 1291)",
  enforceHarnessModelProvider,
);

test(
  "model provider credential headers and request auth are refused on every provider and path",
  rejectModelCredentialHeadersAndRequestAuth,
);

test(
  "embedded startup probes its selected provider and allows graceful Gateway shutdown",
  checkEmbeddedStartupProbe,
);

test(
  "SDK resource requirements still require explicit CPU and memory requests and limits",
  checkRequiredResourceFields,
);

test("production drivers reject injected clients and fail closed without their kubeconfig", async () => {
  for (const clients of [{}, undefined]) {
    assert.throws(
      () => createKubernetesComputeDriver({ ...options(), clients }),
      SharedConfigurationValidationError,
    );
  }

  const inheritedClients = Object.assign(Object.create({ clients: {} }), options());
  assert.throws(
    () => createKubernetesComputeDriver(inheritedClients),
    SharedConfigurationValidationError,
  );

  const driver = createKubernetesComputeDriver(
    options({
      authentication: {
        mode: "kubeconfig",
        kubeconfigPath: `/tmp/openclaw-enterprise-conformance/missing-kubeconfig-${process.pid}`,
        context: contextName,
      },
    }),
  );

  assert.deepEqual(await driver.ensureNamespace(tenant), {
    namespaceId: tenant.id,
    namespaceReady: false,
    failure: "retryable",
    reason: "Namespace preparation failed.",
  });
});

test("Kubernetes lifecycle owners cannot be replaced after their first operation begins", async () => {
  const selected = {
    id: "configuration-selected",
    capability: "configuration",
    implementation: "local-selected",
    computeLifecycleHooks: { async beforeWorkloadStart() {} },
  };
  const driver = new KubernetesComputeDriver(options(), { lifecycleDrivers: [selected] });

  // Startup composition may configure trusted owners before any tenant resource is touched.
  assert.doesNotThrow(() => driver.setLifecycleDrivers([selected]));

  const operation = driver.ensureNamespace(tenant);

  // Freeze ownership synchronously so an in-flight reconciliation cannot lose its revocation owner.
  assert.throws(() => driver.setLifecycleDrivers([]), /owners cannot change.*operations begin/i);
  await operation;
  assert.doesNotThrow(() => driver.setLifecycleDrivers([selected]));
  assert.throws(
    () =>
      driver.setLifecycleDrivers([
        {
          ...selected,
          computeLifecycleHooks: { async beforeWorkloadStart() {} },
        },
      ]),
    /owners cannot change.*operations begin/i,
  );
  assert.throws(() => driver.setLifecycleDrivers([]), /owners cannot change.*operations begin/i);
});

test("Kubernetes lifecycle hooks never run before cluster ownership and workload identity checks", async () => {
  const calls = [];
  const selected = {
    id: "configuration-selected",
    capability: "configuration",
    implementation: "local-selected",
    computeLifecycleHooks: {
      async beforeWorkloadStart() {
        calls.push("workload-start");
      },
      async beforeWorkloadStop() {
        calls.push("workload-stop");
      },
    },
  };
  const driver = new KubernetesComputeDriver(
    options({
      authentication: {
        mode: "kubeconfig",
        kubeconfigPath: `/tmp/openclaw-enterprise-conformance/missing-lifecycle-${process.pid}`,
        context: contextName,
      },
    }),
    { lifecycleDrivers: [selected] },
  );
  const foreignRevision = {
    id: "revision-foreign-1",
    namespaceId: tenant.id,
    agentId: "agent-foreign",
    development: true,
    revision: 1,
    configurationId: "cfg_00000000-0000-4000-8000-000000000001",
    configurationKind: "agent",
    configurationGeneration: 1,
    configuration: {
      agents: { defaults: { model: "codex/gpt-5" } },
      gateway: { controlUi: { enabled: false } },
      logging: {
        level: "info",
        consoleLevel: "info",
        consoleStyle: "json",
      },
      diagnostics: { otel: { logs: false } },
    },
    harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
    harnessAuth: apiKeyAuth,
    credentialSources: [startupSource],
    compute: { id: "another-driver", implementation: "another-implementation" },
    servicePrincipalId: "service-principal-agent-foreign",
    createdAt: tenant.createdAt,
  };

  // Hooks cannot prepare or revoke tenant infrastructure until its cluster ownership is verified.
  const namespacePreparation = await driver.ensureNamespace(tenant);
  assert.deepEqual(
    { ...namespacePreparation, failure: undefined, reason: undefined },
    {
      namespaceId: tenant.id,
      namespaceReady: false,
      failure: undefined,
      reason: undefined,
    },
  );
  assert.match(namespacePreparation.failure, /^(?:permanent|retryable)$/);
  const namespaceDeletion = await driver.deleteNamespace({ ...tenant, status: "deleting" });
  assert.deepEqual(
    { ...namespaceDeletion, failure: undefined },
    {
      namespaceId: tenant.id,
      namespaceDeleted: false,
      failure: undefined,
    },
  );
  assert.match(namespaceDeletion.failure, /^(?:permanent|retryable)$/);

  admitRevisionHarness(driver, foreignRevision);
  // Another Compute Driver's revision must never trigger this driver's credential lifecycle.
  assert.deepEqual(await driver.prepareRevision(foreignRevision), {
    namespaceId: tenant.id,
    agentId: foreignRevision.agentId,
    revisionId: foreignRevision.id,
    ready: false,
  });
  await assert.rejects(driver.retireRevision(foreignRevision), /another Compute Driver/i);
  assert.deepEqual(calls, []);
});

test(
  "containment-only Sandbox cleanup retries after its Compute-owned workload is absent",
  checkContainmentRetirementRetry,
);

test("the official Kubernetes client rejects ambiguous identity and insecure API servers", async (t) => {
  for (const scenario of await writeUnsafeKubeconfigs(t)) {
    const driver = createKubernetesComputeDriver(
      options({
        authentication: {
          mode: "kubeconfig",
          kubeconfigPath: scenario.kubeconfigPath,
          context: scenario.context,
        },
      }),
    );

    // Unsafe cluster configuration is permanently rejected before contacting its API server.
    // An unrefused fixture fails later at the unreachable port, which is retryable, so
    // `permanent` is what proves the validator refused it.
    const refused = await driver.ensureNamespace(tenant);
    assert.deepEqual(
      { ...refused, reason: undefined },
      {
        namespaceId: tenant.id,
        namespaceReady: false,
        failure: "permanent",
        reason: undefined,
      },
      scenario.name,
    );
    // The refusal names the kubeconfig check, not the generic fallback.
    assert.match(refused.reason, /kube/i, scenario.name);
  }

  // The safe kubeconfig these scenarios depart from passes validation and fails only at the
  // unreachable API server, which is retryable.
  const safe = await writeSafeKubeconfig(t);
  const driver = createKubernetesComputeDriver(
    options({
      authentication: {
        mode: "kubeconfig",
        kubeconfigPath: safe.kubeconfigPath,
        context: safe.context,
      },
    }),
  );
  assert.deepEqual(await driver.ensureNamespace(tenant), {
    namespaceId: tenant.id,
    namespaceReady: false,
    failure: "retryable",
    reason: "Namespace preparation failed.",
  });
});

test(
  "immutable image policy accepts digests and rejects mutable tags",
  enforceImmutableImagePolicy,
);

// Kubernetes refuses to pull an image whose repository path has an uppercase letter
// (InvalidImageName), with or without a digest. Profile preflight and the chart refuse it too;
// only the registry host (the first component, when a / follows it) and the tag may use it.
test("Compute refuses an uppercase image repository path", rejectUppercaseImageRepository);

test(
  "projected ServicePrincipal tokens require an audience and bounded expiration",
  validateProjectedServicePrincipalTokens,
);

test("provider-owned Harness requirements preserve the exact projected ServicePrincipal identity", () => {
  const runtime = {
    transportSecretPrefix: "transport",
    gatewayStorageClassName: "local-path",
  };
  const driver = createKubernetesComputeDriver(
    options({
      runtime,
      servicePrincipalCredentials: {
        mode: "projectedServiceAccountToken",
        audience: "openclaw-controller",
        expirationSeconds: 900,
      },
    }),
  );
  const ownership = {
    namespaceId: tenant.id,
    agentId: "agt_00000000-0000-4000-8000-000000000001",
    revisionId: "rev_00000000-0000-4000-8000-000000000001",
    serviceAccountId: "sa_00000000-0000-4000-8000-000000000001",
    servicePrincipalId: "service-agent-agt_00000000-0000-4000-8000-000000000001",
  };
  const workload = driver.deployment({
    name: "agent-projected-identity",
    ownership,
    namespace: { name: kubernetesNamespaceName(tenant.id), plane: "execution" },
    images: { runtime: "agent:local", workspaceSetup: driver.options.images.gateway },
    serviceAccountName: "agent-projected-identity",
    program: { kind: "codex-app-server" },
    environment: {},
    loggingLevel: "info",
    harnessAuth: preparedAuth(driver, kubernetesNamespaceName(tenant.id), false),
  });

  const launch = (selected) =>
    selected.harnessLaunch({
      name: "agent-projected-identity",
      ownership,
      image: "agent:local",
      serviceAccountName: "agent-projected-identity",
      environment: {},
      loggingLevel: "info",
      auth: preparedAuth(selected, kubernetesNamespaceName(tenant.id), false),
      program: { kind: "codex-app-server" },
      owner: "sandbox",
    });
  const requirements = launch(driver);
  /** @type {unknown} */
  const observedWorkload = workload;
  /** @type {unknown} */
  const observedRequirements = requirements;
  providerObservation.checkProviderProjectedLabels(
    ownership,
    observedWorkload,
    observedRequirements,
  );
  assert.deepEqual(requirements.workloadIdentity, {
    serviceAccountName: workload.spec.template.spec.serviceAccountName,
    token: {
      audience: "openclaw-controller",
      expirationSeconds: 900,
      mountPath: "/var/run/secrets/openclaw/service-principal",
      path: "token",
      readOnly: true,
    },
  });

  const withoutProjection = createKubernetesComputeDriver(options({ runtime }));
  assert.equal(launch(withoutProjection).workloadIdentity, undefined);
});

test("the OpenShell Sandbox Driver renders no client Pod template labels", async () => {
  const compute = createKubernetesComputeDriver(
    options({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
      servicePrincipalCredentials: {
        mode: "projectedServiceAccountToken",
        audience: "openclaw-controller",
        expirationSeconds: 900,
      },
    }),
  );
  // Every optional ownership field is set, so the Harness requirements carry the
  // widest label set Compute can produce. Build them for the same Agent and
  // revision the sandbox fixture provisions, so the object-label assertions
  // describe one coherent ownership identity.
  const client = workspaceGatewayClient();
  const driver = new ManagedOpenShellSandbox(
    buildSandboxInstallation().drivers.sandbox.configuration,
    { id: "openshell-sandbox", backend: backendFor(client) },
  );
  const { context, revision, requirements } = runtimeSandboxFixture(driver);
  const launch = compute.harnessLaunch({
    name: "agent-label-admission",
    ownership: {
      namespaceId: context.namespace.id,
      agentId: revision.agentId,
      revisionId: revision.id,
      serviceAccountId: "sa_00000000-0000-4000-8000-000000000003",
      servicePrincipalId: `service-agent-${revision.agentId}`,
    },
    image: "agent:local",
    serviceAccountName: "agent-label-admission",
    environment: {},
    loggingLevel: "info",
    auth: preparedAuth(compute, kubernetesNamespaceName(context.namespace.id), false),
    program: { kind: "codex-app-server" },
    owner: "sandbox",
  });
  /** @type {unknown} */
  const widest = compute.sandboxRequirements(launch, revision.agentId);
  /** @type {{ labels: Record<string, string> }} */
  const widestLabels = widest;
  assert.ok(
    ["openclaw.dev/namespace", "openclaw.dev/agent", "app.kubernetes.io/managed-by"].every((key) =>
      Object.hasOwn(widestLabels.labels, key),
    ),
    "the widest Compute requirements must still carry the full ownership label set",
  );
  // The gateway's `allowed_pod_labels` gate refuses client-set keys by default, and no
  // OCE component selects a sandbox Pod by label. The Driver must forward none of the
  // requirement labels as `template.labels`; ownership stays on the Sandbox object.
  /** @type {ReturnType<typeof storedSandbox> | undefined} */
  let request;
  client.createSandbox = async (value) => {
    request = structuredClone(storedSandbox(value));
    return storedSandbox(value);
  };
  client.getSandbox = async () => request;
  client.getService = async () =>
    harnessService(request?.name ?? "", "", "http://codex.example.test:8080/");
  requirements.labels = widestLabels.labels;
  await driver.ensureNamespace(context);
  await driver.provisionHarness({
    ...context,
    revision: completeWorkspaceRevision(revision, requirements),
    requirements,
  });
  assert.ok(request, "the Gateway must have received a Sandbox create request");
  assert.equal(
    request.spec?.template?.labels,
    undefined,
    "the managed create request must not send client Pod template labels",
  );
  // The Sandbox object keeps the full ownership labels the Driver verifies on read-back.
  assert.deepEqual(request.labels, widestLabels.labels);
});

/** @type {unknown} */
const providerObservationFactory = providerReadinessFixture;

test("provider Harness readiness requires exactly one live matching Pod", async (t) => {
  await providerObservation.checkExactProviderHarnessReadiness(t, providerObservationFactory);
});

test(
  "provider Harness readiness rejects malformed or incomplete Pod observations",
  checkMalformedProviderPodObservations,
);

test(
  "provider Harness activation fails before routing on absent, ambiguous, or malformed Pods",
  checkProviderActivationBeforeRouting,
);

test("provider Harness requires its assigned network profile before readiness and activation", async () => {
  await providerObservation.checkProviderAssignedNetworkProfile(providerObservationFactory);
});

test("provider Harness public trust rejects invalid material and composes with execution trust", async (t) => {
  const provider = await harnessTlsFixture(t);
  const execution = await harnessTlsFixture(t);
  for (const crossCluster of [false, true]) {
    const configured = crossCluster
      ? twoClusterOptions()
      : routedOptions({
          runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
        });
    configured.network.providerHarness = {
      namespace: "provider",
      podLabels: { app: "provider" },
      address: "10.43.0.50",
      port: 8443,
    };
    if (crossCluster) {
      configured.executionCluster.caBundle = execution.caBundle;
    }
    const driver = new KubernetesComputeDriver(configured);
    const revision = routedRevision(driver);
    const target = { name: kubernetesNamespaceName(tenant.id), plane: "control" };
    const ownership = { namespaceId: tenant.id, agentId: revision.agentId };
    const configuration = driver.gatewayConfiguration(revision, "node", target);
    const endpoint = {
      url: "wss://harness.example.test:8443/",
      tls: { caBundle: provider.caBundle },
    };
    const render = (value) =>
      driver.deployment({
        name: `gateway-${digest(revision.agentId)}`,
        ownership,
        namespace: target,
        images: {
          runtime: configured.images.gateway,
          workspaceSetup: driver.options.images.gateway,
        },
        serviceAccountName: "gateway-account",
        program: { kind: "gateway" },
        environment: {},
        loggingLevel: "info",
        configuration,
        providerEndpoint: value,
      });
    const writes = [];
    driver.apiClients = Promise.resolve({
      core: {
        async readNamespacedConfigMap() {
          throw Object.assign(new Error("not found"), { statusCode: 404 });
        },
        async patchNamespacedConfigMap({ body }) {
          writes.push(body);
        },
      },
    });
    await driver.reconcileHarnessTrust(revision, endpoint, target);
    assert.deepEqual(writes[0].data, {
      "ca-bundle.pem": provider.caBundle + (crossCluster ? "\n" + execution.caBundle : ""),
    });
    const pod = render(endpoint).spec.template.spec;
    const roots = pod.containers[0].env.filter(({ name }) => name === "NODE_EXTRA_CA_CERTS");
    assert.deepEqual(roots, [
      { name: "NODE_EXTRA_CA_CERTS", value: "/etc/openclaw-harness-trust/ca-bundle.pem" },
    ]);
    const system = render({ url: endpoint.url }).spec.template.spec;
    assert.equal(
      system.volumes.some(({ name }) => name === "harness-trust"),
      false,
    );
    assert.deepEqual(
      system.containers[0].env.filter(({ name }) => name === "NODE_EXTRA_CA_CERTS"),
      crossCluster
        ? [{ name: "NODE_EXTRA_CA_CERTS", value: "/etc/openclaw/execution-ca.pem" }]
        : [],
    );
    for (const tls of [
      { caBundle: "" },
      { caBundle: "not a certificate" },
      { caBundle: provider.cert },
      { caBundle: provider.caBundle + provider.key },
      { caBundle: provider.caBundle, privateKey: provider.key },
      { caBundlePath: provider.rootCertificatePath },
    ]) {
      assert.throws(() => render({ url: endpoint.url, tls }), /TLS trust/);
      const before = writes.length;
      await assert.rejects(
        driver.reconcileHarnessTrust(revision, { url: endpoint.url, tls }, target),
        /TLS trust/,
      );
      assert.equal(writes.length, before, "invalid trust must fail before any ConfigMap write");
    }
    assert.throws(
      () => render({ ...endpoint, url: "ws://harness.example.test:8443/" }),
      /TLS trust requires a WSS endpoint/,
    );
  }
});

test(
  "provider Harness readiness preserves API errors and owner cancellation",
  checkProviderReadinessErrorsAndCancellation,
);

test(
  "Kubernetes reads ride out a short API outage and honor Retry-After",
  checkKubernetesReadRetryAfter,
);

test(
  "an owner cancellation ends a Kubernetes retry wait at once",
  checkKubernetesRetryOwnerCancellation,
);

test("revision lifecycle rejects invalid ownership and unsupported workloads before cluster access", async (t) => {
  const driver = createKubernetesComputeDriver(options());
  const revision = {
    id: "revision-a-1",
    namespaceId: tenant.id,
    agentId: "agent-a",
    development: true,
    revision: 1,
    configurationId: "cfg_00000000-0000-4000-8000-000000000001",
    configurationKind: "agent",
    configurationGeneration: 1,
    gatewayManagedMode: false,
    configuration: {
      agents: { defaults: { model: "codex/gpt-5" } },
      gateway: { controlUi: { enabled: false } },
      logging: {
        level: "info",
        consoleLevel: "info",
        consoleStyle: "json",
      },
      diagnostics: { otel: { logs: false } },
    },
    harness: { id: "codex", version: "1.0.0", mode: "dedicated" },
    harnessAuth: apiKeyAuth,
    credentialSources: [startupSource],
    compute: { id: driver.id, implementation: driver.implementation },
    servicePrincipalId: "service-principal-agent-a",
    createdAt: tenant.createdAt,
  };

  admitRevisionHarness(driver, revision);
  const managed = { ...revision, gatewayManagedMode: true };
  const unsupportedManaged = {
    name: "ConfigurationHarnessError",
    message:
      "Agent setting gatewayManagedMode requires a supported Gateway runtime on Kubernetes Compute.",
  };
  assert.throws(() => driver.admitRevision(managed), unsupportedManaged);
  await assert.rejects(driver.prepareRevision(managed), unsupportedManaged);
  await assert.rejects(driver.activateRevision(managed), unsupportedManaged);

  for (const provider of ["slack", "msteams"]) {
    for (const configuration of [{ enabled: true }, { accounts: { support: { enabled: true } } }]) {
      await assert.rejects(
        driver.prepareRevision({
          ...revision,
          configuration: { ...revision.configuration, channels: { [provider]: configuration } },
        }),
        /is not a supported channel/i,
      );
    }
  }

  const anotherCompute = { id: "another-driver", implementation: "another-implementation" };
  // Vary each pin independently: two mismatches would hide a missing ownership check.
  const mismatchedPins = [
    { ...revision.compute, id: anotherCompute.id },
    { ...revision.compute, implementation: anotherCompute.implementation },
  ].map((compute) => ({ ...revision, compute }));
  const clients = t.mock.method(driver, "clients", () => {
    assert.fail("Invalid revision reached the Kubernetes client");
  });
  for (const invalid of mismatchedPins) {
    await assert.rejects(driver.stopRevision(invalid), /Refusing to stop .*another Compute Driver/);
    await assert.rejects(
      driver.retireRevision(invalid),
      /Refusing to retire .*another Compute Driver/,
    );
  }
  for (const invalid of [
    ...mismatchedPins,
    { ...revision, compute: { ...revision.compute, ...anotherCompute } },
    { ...revision, servicePrincipalId: undefined },
    { ...revision, servicePrincipalId: " " },
  ]) {
    assert.deepEqual(await driver.prepareRevision(invalid), {
      namespaceId: tenant.id,
      agentId: revision.agentId,
      revisionId: revision.id,
      ready: false,
    });
  }

  assert.equal(clients.mock.callCount(), 0);
  clients.mock.restore();

  for (const invalid of [
    { ...revision, configurationId: " " },
    { ...revision, configurationKind: "gateway" },
    { ...revision, revision: 0 },
    { ...revision, configurationGeneration: 0 },
    { ...revision, configurationGeneration: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    // Reject incompatible immutable snapshots before touching an Agent's Kubernetes resources.
    await assert.rejects(driver.prepareRevision(invalid), /Configuration/i);
  }

  const { id, version, mode } = revision.harness;
  await assert.rejects(driver.prepareRevision({ ...revision, harness: { id, version, mode } }), {
    message: "Saved Harness settings are missing, malformed, or unsupported.",
  });

  const harnessWithoutMode = { ...revision.harness };
  delete harnessWithoutMode.mode;
  for (const harness of [
    { ...revision.harness, mode: "embedded" },
    harnessWithoutMode,
    { ...revision.harness, mode: "remote" },
  ]) {
    // Invalid explicit topology must fail before a missing kubeconfig can touch cluster resources.
    await assert.rejects(driver.prepareRevision({ ...revision, harness }), {
      message: "The selected credentials require staged credential delivery.",
    });
  }

  const production = new KubernetesComputeDriver(
    routedOptions({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        channelEgress: channelEgressOptions,
      },
      servicePrincipalCredentials: {
        mode: "projectedServiceAccountToken",
        audience: "openclaw-controller",
        expirationSeconds: 900,
      },
    }),
    {
      nodeEnrollment: {},
      sandboxDriver: {
        id: "sandbox-native-worker",
        implementation: "test/native-worker",
        capability: "sandbox",
        supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
        facets: ["networking", "filesystem", "process"],
        async provisionHarness() {},
        async cleanup() {},
      },
    },
  );
  assertDedicatedOpenClawCatalog();
  await assertKubernetesOperatorCredentials(production, revision);

  const embeddedRevision = {
    ...revision,
    compute: { id: production.id, implementation: production.implementation },
    harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
    harnessAuth: embeddedAuth,
    credentialSources: [startupSource],
    configuration: { ...revision.configuration, agents: { defaults: { model: "openai/gpt-5" } } },
  };
  await assertEmbeddedOpenClawConfiguration(production, revision.harness, embeddedRevision);

  const namespace = kubernetesNamespaceName(tenant.id);
  const agentHash = createHash("sha256").update(revision.agentId).digest("hex");
  const gateway = production.deployment({
    name: `gateway-${agentHash.slice(0, 12)}`,
    ownership: { namespaceId: tenant.id, agentId: revision.agentId },
    namespace: { name: namespace, plane: "execution" },
    images: {
      runtime: "openclaw-enterprise/gateway-fixture:local",
      workspaceSetup: production.options.images.gateway,
    },
    serviceAccountName: `agent-${agentHash.slice(0, 12)}`,
    program: { kind: "gateway" },
    environment: {},
    loggingLevel: production.gatewayConfiguration(embeddedRevision).loggingLevel,
    configuration: production.gatewayConfiguration(embeddedRevision),
    embedded: true,
    workloadServicePrincipalId: revision.servicePrincipalId,
    harnessAuth: preparedAuth(production, namespace, true),
  });
  const pod = gateway.spec.template.spec;
  const environment = Object.fromEntries(pod.containers[0].env.map((entry) => [entry.name, entry]));

  // The combined Agent workload receives its own projected identity.
  assert.equal(pod.serviceAccountName, `agent-${agentHash.slice(0, 12)}`);
  assert.ok(pod.volumes.some(({ name }) => name === "openclaw-service-principal"));
  assert.equal(environment.HOME.value, "/home/node");
  assert.equal(environment.APP_SERVER_TOKEN, undefined);
  assert.equal(environment.APP_SERVER_URL, undefined);

  const policies = production
    .agentNetworkPolicies(embeddedRevision, {
      name: namespace,
      plane: "execution",
    })
    .map(({ resource }) => resource);
  assert.equal(policies.length, 1);
  assert.deepEqual(policies[0].spec.podSelector.matchLabels, {
    "openclaw.dev/namespace": tenant.id,
    "openclaw.dev/workload-role": "gateway",
    "openclaw.dev/agent": revision.agentId,
    "openclaw.dev/network-profile": "broad-egress-v1",
  });
  assert.deepEqual(policies[0].spec.policyTypes, ["Egress"]);
  assert.deepEqual(policies[0].spec.egress[0].ports, [{ protocol: "TCP", port: 443 }]);

  await assert.rejects(
    driver.retireRevision({ ...revision, compute: { ...anotherCompute } }),
    /another Compute Driver/i,
  );
  await assert.rejects(
    driver.stopRevision({ ...revision, compute: { ...anotherCompute } }),
    /another Compute Driver/i,
  );
});

function assertDedicatedOpenClawCatalog() {
  const native = nativeModelAdmission();
  const production = new KubernetesComputeDriver(
    routedOptions({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
    {
      nodeEnrollment: {},
      sandboxDriver: native.sandboxDriver,
      credentialDeliveryRegistration: native.credentialDeliveryRegistration,
    },
  );

  const harness = { id: "openclaw", version: "1.0.0", mode: "dedicated" };
  const nativeConfiguration = createHarnessConfiguration("openclaw", "gpt-5");
  const withOpenAI = (openai) => ({
    ...nativeConfiguration,
    models: { providers: { openai } },
  });
  const validate = (configuration) =>
    production.validateHarnessAuth(
      {
        ...harness,
        overrides: {
          modelProvider: { protocol: "openai-responses", baseUrl: "https://api.openai.com/v1" },
        },
      },
      native.revision.harnessAuth,
      configuration,
    );
  const baseUrlMismatch =
    "OpenAI model baseUrl must match the resolved Harness modelProvider.baseUrl.";

  assert.doesNotThrow(() => validate(nativeConfiguration));
  // A saved provider may know only a model's ID and a single metadata override.
  const { settings, values } = production.renderModelProvider(
    {
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      models: [{ id: "gpt-5", contextWindow: 32768 }],
    },
    harness,
    nativeConfiguration,
  );
  const saved = {
    ...harness,
    configuration: settings,
    modelProviderId: "mpr_00000000-0000-4000-8000-000000000001",
  };
  production.validateHarnessAuth(saved, native.revision.harnessAuth, values);
  // The same destination check applies to a model selected only for session switching.
  const switching = structuredClone(nativeConfiguration);
  switching.agents.defaults.models["openai/team/other"] = { agentRuntime: { id: "openclaw" } };
  switching.models.providers.openai.models.push({
    ...switching.models.providers.openai.models[0],
    id: "team/other",
    baseUrl: "https://other.example.test/v1",
  });
  assert.throws(() => validate(switching), {
    name: "ConfigurationHarnessError",
    message: baseUrlMismatch,
  });
  // A hand-authored row can also use the OpenClaw catalog defaults.
  validate(
    withOpenAI({ ...nativeConfiguration.models.providers.openai, models: [{ id: "gpt-5" }] }),
  );
  // Provider and model rows must match the explicit endpoint the Harness will use.
  assert.throws(
    () =>
      validate(
        withOpenAI({
          ...nativeConfiguration.models.providers.openai,
          baseUrl: "https://models.example.test/inference/v1",
          api: "openai-completions",
        }),
      ),
    { name: "ConfigurationHarnessError", message: baseUrlMismatch },
  );

  // Catalog refusals identify the setting the caller fixes (finding 1116).
  const openaiRow = nativeConfiguration.models.providers.openai;
  const withEntry = (entry) =>
    withOpenAI({ ...openaiRow, models: [{ ...openaiRow.models[0], ...entry }] });
  for (const [configuration, setting, requirement] of [
    [
      withOpenAI(undefined),
      "models.providers.openai.models",
      "must list the selected OpenAI models: Dedicated OpenClaw requires an explicit native model catalog",
    ],
    [
      withOpenAI({ ...openaiRow, headers: { "x-feature": "on" } }),
      "models.providers.openai.headers",
      "must be unset on Dedicated OpenClaw",
    ],
    [
      withOpenAI({ ...openaiRow, models: [openaiRow.models[0], openaiRow.models[0]] }),
      "models.providers.openai.models",
      "must hold exactly one entry for each selected openai model on Dedicated OpenClaw",
    ],
    // OpenClaw merges entries whose ids match after trimming, so an unselected entry with a
    // padded id could override the selected endpoint.
    [
      withOpenAI({
        ...openaiRow,
        models: [
          openaiRow.models[0],
          { id: ` ${openaiRow.models[0].id}`, baseUrl: "https://other.example.test/v1" },
        ],
      }),
      "models.providers.openai.models",
      "must hold exactly one entry for each selected openai model on Dedicated OpenClaw",
    ],
    [
      withEntry({ headers: { "x-feature": "on" } }),
      "models.providers.openai.models.0.headers",
      "must be unset on Dedicated OpenClaw",
    ],
    ...[
      "not a url",
      "http://models.example.test/v1",
      "https://models.example.test:8443/v1",
      "https://models.example.test/v1?key=forbidden",
      "https://models.example.test/v1#fragment",
      "https://*.example.test/v1",
      "https://models.example.test/other",
    ].map((baseUrl) => [withEntry({ baseUrl }), "models.providers.openai.models.0.baseUrl"]),
    [
      withEntry({ maxTokens: 0 }),
      "models.providers.openai.models.0",
      "must use positive integers for supplied contextWindow and maxTokens",
    ],
    [
      withEntry({ cost: { ...openaiRow.models[0].cost, input: -1 } }),
      "models.providers.openai.models.0.cost",
      "must supply non-negative input, output, cacheRead and cacheWrite prices",
    ],
    [
      withEntry({ reasoning: "yes" }),
      "models.providers.openai.models.0.reasoning",
      "must be true or false",
    ],
    [
      withEntry({ input: ["audio"] }),
      "models.providers.openai.models.0.input",
      'must be a nonempty list of "text" and "image"',
    ],
    [
      withEntry({ thinkingLevelMap: { high: 3 } }),
      "models.providers.openai.models.0.thinkingLevelMap",
      "must map thinking levels to strings or null",
    ],
    // Preparation refused this only after a dedicated deployment stopped its predecessors.
    [
      {
        ...nativeConfiguration,
        agents: {
          ...nativeConfiguration.agents,
          defaults: {
            ...nativeConfiguration.agents.defaults,
            embeddedAgent: { runtimeServer: { url: "ws://127.0.0.1:1" } },
          },
        },
      },
      "agents.defaults.embeddedAgent.runtimeServer",
      "must be unset on Dedicated OpenClaw: the selected Compute Driver owns the runtime transport",
    ],
  ]) {
    assert.throws(
      () => validate(configuration),
      {
        name: "ConfigurationHarnessError",
        message: setting.endsWith(".baseUrl")
          ? baseUrlMismatch
          : `Configuration setting ${setting} ${requirement}.`,
      },
      setting,
    );
  }
}

async function assertKubernetesOperatorCredentials(production, revision) {
  const serviceAccountId = "sa_00000000-0000-4000-8000-000000000001";
  const serviceAccount = {
    method: "codex_pat",
    source: { kind: "service_account", namespaceId: tenant.id, id: serviceAccountId },
    backendBinding: {
      backendId: "provider-chatgpt",
      driverId: "chatgpt",
      workspaceId: "ws_1",
      credentialIssued: true,
    },
    credential: {
      kind: "access_token",
      secretRef: {
        name: `service-account-${createHash("sha256")
          .update(serviceAccountId)
          .digest("hex")
          .slice(0, 32)}`,
        key: "token",
      },
    },
  };
  const accessTokenRevision = {
    ...revision,
    compute: { id: production.id, implementation: production.implementation },
    harnessAuth: serviceAccount,
    credentialSources: undefined,
    harness: { ...revision.harness, configuration: {} },
  };

  // Operator credentials do not weaken either managed Kubernetes topology.
  for (const [mode, accepted] of [
    [
      "embedded",
      "credential_source for embedded OpenClaw on Kubernetes Compute: change harnessAuth or executionMode",
    ],
    [
      "dedicated",
      "codex_pat or credential_source for Dedicated Codex on Kubernetes Compute: change harnessAuth",
    ],
  ]) {
    await assert.rejects(
      production.prepareRevision({
        ...accessTokenRevision,
        harness: {
          id: mode === "embedded" ? "openclaw" : "codex",
          version: "1.0.0",
          mode,
          overrides: {},
          configuration: {},
        },
        harnessAuth: { method: "runtime" },
      }),
      {
        message: `Agent setting harnessAuth.method must be ${accepted}.`,
      },
    );
  }
  // Unsupported access-token execution and cross-account references fail before cluster access.
  await assert.rejects(
    production.prepareRevision({
      ...accessTokenRevision,
      harness: {
        id: "openclaw",
        version: "1.0.0",
        mode: "embedded",
        overrides: {},
        configuration: {},
      },
    }),
    { message: EMBEDDED_API_KEY_REQUIRED },
  );
  for (const secretRef of [
    { ...serviceAccount.credential.secretRef, name: "service-account-another" },
    { ...serviceAccount.credential.secretRef, key: "another-key" },
  ]) {
    await assert.rejects(
      production.prepareRevision({
        ...accessTokenRevision,
        harnessAuth: {
          ...serviceAccount,
          credential: { ...serviceAccount.credential, secretRef },
        },
      }),
      /admitted account/i,
    );
  }
}

async function assertEmbeddedOpenClawConfiguration(production, dedicatedHarness, embeddedRevision) {
  admitRevisionHarness(production, embeddedRevision);
  // Admission must retain supported model choices without permitting a second credential selector.
  for (const model of ["codex/gpt-5", "openai/gpt-5"]) {
    const configuration = { agents: { defaults: { model } } };
    assert.doesNotThrow(() =>
      production.validateHarnessAuth(dedicatedHarness, apiKeyAuth, configuration),
    );
    assert.equal(configuration.agents.defaults.model, model);
  }
  for (const apiKey of [
    "plaintext-fixture",
    "${ANOTHER_API_KEY}",
    { source: "env", provider: "model", id: "ANOTHER_API_KEY" },
    { source: "store", provider: "model", id: "OPENAI_API_KEY" },
  ]) {
    await assert.rejects(
      production.prepareRevision({
        ...embeddedRevision,
        configuration: {
          ...embeddedRevision.configuration,
          models: { providers: { openai: { apiKey } } },
        },
      }),
      /Harness authentication binding/,
    );
  }
  for (const apiKey of [
    "${OPENAI_API_KEY}",
    { source: "env", provider: "model", id: "OPENAI_API_KEY" },
  ]) {
    assert.doesNotThrow(() =>
      production.validateHarnessAuth(embeddedRevision.harness, apiKeyAuth, {
        ...embeddedRevision.configuration,
        secrets: { providers: { model: { source: "env", allowlist: ["OPENAI_API_KEY"] } } },
        models: { providers: { openai: { apiKey } } },
      }),
    );
  }
  // The startup model probe receives only the binding's credential, so a reference in the
  // selected provider's settings or the primary model's entry cannot resolve. The refusal names
  // the setting, never its value (finding 2828).
  const probeReference = (setting) =>
    `Configuration setting ${setting} must not hold an environment or Secret reference: the startup model check on Kubernetes gets only the Harness credential.`;
  for (const [transport, setting, modelEntry] of [
    [{ baseUrl: "${PROVIDER_URL}" }, "models.providers.openai.baseUrl"],
    [
      { headers: { "x-provider-feature": "${HEADER}" } },
      "models.providers.openai.headers.x-provider-feature",
    ],
    [
      { headers: { "x-provider-feature": { source: "env", provider: "model", id: "HEADER" } } },
      "models.providers.openai.headers.x-provider-feature",
    ],
    [{}, 'agents.defaults.models["openai/gpt-5"].params.user', { params: { user: "${USER}" } }],
    // The first reference is named: list entries by index, a key that is not a plain ID
    // quoted, and the provider before the model entry.
    [{ models: [{ id: "gpt-5", name: "${MODEL_NAME}" }] }, "models.providers.openai.models.0.name"],
    [
      { headers: { "x-feature.v2": "${HEADER}" } },
      'models.providers.openai.headers["x-feature.v2"]',
    ],
    [
      { baseUrl: "${PROVIDER_URL}" },
      "models.providers.openai.baseUrl",
      { params: { user: "${USER}" } },
    ],
  ]) {
    const configuration = {
      ...embeddedRevision.configuration,
      models: { providers: { openai: { apiKey: "${OPENAI_API_KEY}", ...transport } } },
    };
    if (modelEntry !== undefined) {
      configuration.agents = {
        defaults: { ...configuration.agents.defaults, models: { "openai/gpt-5": modelEntry } },
      };
    }
    await assert.rejects(production.prepareRevision({ ...embeddedRevision, configuration }), {
      message: probeReference(setting),
    });
    assert.throws(
      () => production.validateHarnessAuth(embeddedRevision.harness, apiKeyAuth, configuration),
      { name: "ConfigurationHarnessError", message: probeReference(setting) },
    );
  }
  for (const conflicting of [
    { auth: { profiles: { alternate: { provider: "openai", mode: "api_key" } } } },
    { env: { OPENAI_API_KEY: "plaintext-fixture" } },
    { env: { vars: { OPENAI_API_KEY: "plaintext-fixture" } } },
    { models: { providers: { openai: { headers: { Authorization: "Bearer fixture" } } } } },
  ]) {
    await assert.rejects(
      production.prepareRevision({
        ...embeddedRevision,
        configuration: { ...embeddedRevision.configuration, ...conflicting },
      }),
      /Harness authentication binding/,
    );
  }
  // Channel credentials must never enter the combined embedded Agent and gateway workload.
  for (const provider of ["slack", "msteams"]) {
    await assert.rejects(
      production.prepareRevision({
        ...embeddedRevision,
        configuration: {
          ...embeddedRevision.configuration,
          channels: { [provider]: { enabled: true } },
        },
      }),
      /is not a supported channel/i,
    );
  }
}

test(
  "resource quantities reject negative workloads and preserve signed zero",
  checkSignedResourceQuantities,
);

test(
  "resource quantities reject bare numbers with structured field diagnostics",
  checkResourceQuantityDiagnostics,
);

// Expected ordering comes from the API server's Quantity.Cmp semantics. These
// values exercise decimal/binary equivalence, Nano rounding, exact large integers
// and BinarySI saturation that a floating-point conversion cannot preserve.
test(
  "counted ResourceQuota values obey native integer precision before construction",
  checkCountedQuotaPrecision,
);

test(
  "resource requests must fit their limits before Namespace or workload preparation",
  checkResourceRequestLimits,
);

test(
  "transport secret prefix must produce a DNS-safe credential Secret name",
  checkTransportSecretPrefix,
);

test(
  "real gateways require an explicit SQLite-compatible storage class",
  checkRequiredGatewayStorageClass,
);

test(
  "gateway storage class names must be Kubernetes resource names",
  checkGatewayStorageClassNames,
);

test(
  "Gateway storage capacity rejects invalid configuration before cluster operations",
  checkGatewayStorageCapacity,
);

test(
  "Gateway and Harness storage are separate and preserve ephemeral Codex credentials",
  checkGatewayAndHarnessStorage,
);

test(
  "runtime node selector schedules gateways and their private-state initialization together",
  checkGatewayStoragePlacement,
);

test(
  "Harness workspace preparation creates private directories and resumes an interrupted move",
  checkWorkspacePreparation,
);

test(
  "Harness workspace preparation moves read-only directories and reports blocked ownership",
  // Root ignores directory modes, so only a non-root run exercises these paths.
  { skip: process.getuid?.() === 0 && "root ignores directory permissions" },
  checkReadOnlyWorkspacePreparation,
);

test(
  "Harness claim reuse retains owned RWO storage without mutation and rejects RWX, foreign or invalid claims",
  checkHarnessWorkspaceClaimOwnership,
);

test(
  "private gateway claim reuse and deletion verify exact ownership and storage before mutation",
  checkGatewayPrivateStateClaimOwnership,
);

test(
  "stopping a Kubernetes revision and retiring its predecessor retains Agent storage",
  checkStopRetainsAgentStorage,
);

test(
  "stopping a managed revision whose retained Sandbox still carries client Pod labels refuses before the stop",
  checkManagedLabeledSandboxStopRefusal,
);

test(
  "replacement admission resolves an adopted Kubernetes namespace before checking its Sandbox",
  checkManagedLabeledSandboxAdoptedNamespace,
);

for (const cutover of ["already deployed", "during Deployment deletion", "during route deletion"]) {
  test(`stopping a predecessor preserves its replacement ${cutover}`, () =>
    checkStopPreservesReplacement(cutover));
}

test(
  "stopping a containment-only Kubernetes revision removes its workload before Sandbox cleanup",
  checkContainmentStopOrder,
);

// The termination wait refuses a listed Pod outside its selector at once instead of waiting
// for it to end (finding 1581). The Pod would be gone after two polls, so a wait that accepts
// it finishes the stop instead.
test(
  "a workload termination wait refuses a Pod of another revision",
  checkForeignWorkloadPodRefusal,
);

test(
  "a refused candidate's stop deletes its Harness before the Gateway drains",
  checkRefusedCandidateStopOrder,
);

test(
  "an Agent stop's Gateway drain yields to due work and keeps the Harness until it ends",
  checkGatewayDrainYield,
);

test(
  "stopping a provider-owned Kubernetes revision waits for Sandbox workload termination",
  checkProviderStopTermination,
);

test("stop and retirement end credential-source access through Sandbox cleanup", async () => {
  // Salvaged from #146: stop and retirement must still shut the workload down when credential
  // cleanup is uncertain, and must not report completion until it is confirmed. On main the
  // Credential Gateway attachment lives only in the paired Sandbox, so Sandbox cleanup is the
  // withdrawal; OCC has no withdraw caller, and a failed cleanup must keep the work retryable.
  const cleanupCalls = [];
  let failCleanup = true;
  let podObservations = 0;
  const sandboxDriver = {
    id: "sandbox-credential-stop",
    implementation: "test/provider-owned",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking", "filesystem", "process"],
    async provisionHarness() {
      assert.fail("stop and retirement must not provision a Harness workload");
    },
    async cleanup(context) {
      cleanupCalls.push(context.revision?.id);
      if (failCleanup) {
        failCleanup = false;
        throw new Error("sandbox cleanup failed");
      }
    },
  };
  const driver = new KubernetesComputeDriver(options(), { sandboxDriver });
  const revision = routedRevision(driver, {
    id: "revision-credential-stop",
    sandboxDriverId: sandboxDriver.id,
  });
  const namespace = kubernetesNamespaceName(revision.namespaceId);
  const namespaceReads = lifecycleNamespaceReads(driver, namespace, revision.namespaceId);
  const notFound = () => Object.assign(new Error("Not found"), { code: 404 });
  driver.apiClients = Promise.resolve({
    core: {
      async readNamespacedSecret() {
        throw notFound();
      },
      async readNamespacedService() {
        throw notFound();
      },
      async readNamespacedServiceAccount() {
        throw notFound();
      },
      async readNamespacedPersistentVolumeClaim() {
        throw notFound();
      },
      async readNamespacedConfigMap() {
        throw notFound();
      },
      ...namespaceReads,
      async listNamespacedPod(request) {
        const selected = labelSelectorLabels(request.labelSelector);
        if (selected["openclaw.dev/workload-role"] === "agent") {
          // The Harness is only observed as gone after its Sandbox cleanup succeeded.
          assert.equal(failCleanup, false);
          podObservations += 1;
        }
        return { apiVersion: "v1", kind: "PodList", items: [] };
      },
    },
    apps: {
      async readNamespacedDeployment() {
        throw notFound();
      },
    },
    networking: {
      async readNamespacedNetworkPolicy() {
        throw notFound();
      },
    },
    objects: {
      async read() {
        throw notFound();
      },
    },
  });

  // An uncertain cleanup fails the stop, so the worker keeps the stop pending and retries.
  await assert.rejects(driver.stopRevision(revision), /sandbox cleanup failed/);
  assert.deepEqual(cleanupCalls, [revision.id]);
  assert.equal(podObservations, 0);

  await driver.stopRevision(revision);
  assert.deepEqual(cleanupCalls, [revision.id, revision.id]);
  assert.equal(podObservations, 1);

  // Retirement of the same revision repeats the idempotent cleanup instead of skipping it.
  await driver.retireRevision(revision);
  assert.deepEqual(cleanupCalls, [revision.id, revision.id, revision.id]);
  assert.equal(podObservations, 2);
});

test(
  "retiring a running embedded revision waits for gateway Pods and removes owned artifacts",
  checkEmbeddedGatewayRetirement,
);

// Finding 860: retiring the last OpenShell revision left the workspace-node pair
// (supervisor egress to the Gateway, Gateway ingress from supervisors) in the namespace.
for (const stopped of [false, true]) {
  test(`retiring the last ${stopped ? "stopped " : ""}OpenShell revision removes every Agent NetworkPolicy it wrote`, async (t) => {
    const tls = await harnessTlsFixture(t);
    const cleanupCalls = [];
    const driver = new KubernetesComputeDriver(options(openShellPolicyOptions(options().network)), {
      sandboxDriver: openShellPolicySandbox(
        {
          async workspaceNodePeerLabels({ revision: target }) {
            return supervisorPeerLabels(target.id);
          },
          async cleanup(context) {
            cleanupCalls.push(context.revision.id);
          },
        },
        "retirement must not provision a Harness",
      ),
    });
    const revision = routedRevision(driver, {
      id: "revision-openshell-retirement",
      agentId: "agent-openshell-retirement",
      sandboxDriverId: "sandbox-provider",
    });
    const namespace = kubernetesNamespaceName(revision.namespaceId);
    const target = { name: namespace, plane: "execution" };
    const gatewayName = `gateway-${digest(revision.agentId)}`;
    const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
    const key = (kind, name) => `${kind}:${name}`;
    const objects = new Map();
    const save = (object) => {
      assert.equal(object.metadata.namespace ?? namespace, namespace);
      object.metadata.uid ??= `${object.metadata.name}-uid`;
      objects.set(key(object.kind, object.metadata.name), structuredClone(object));
    };
    save({
      ...driver.manifest("v1", "Namespace", namespace, { namespaceId: revision.namespaceId }),
      status: { phase: "Active" },
    });
    // Stop already removed the Gateway Deployment; Agent deletion then retires the revision.
    if (!stopped) {
      const gateway = driver.manifest("apps/v1", "Deployment", gatewayName, ownership, target);
      gateway.metadata.annotations["openclaw.dev/agent-revision-id"] = revision.id;
      gateway.metadata.resourceVersion = "1";
      save(gateway);
    }
    const policies = [
      ...driver
        .agentNetworkPolicies(revision, target, {}, [supervisorPeerLabels(revision.id)])
        .map(({ resource }) => resource),
      // An earlier controller's supervisor egress policy (finding 1127).
      driver.manifest(
        "networking.k8s.io/v1",
        "NetworkPolicy",
        `allow-workspace-node-gateway-${digest(revision.agentId)}`,
        ownership,
        target,
      ),
    ];
    const policyNames = policies.map(({ metadata }) => metadata.name);
    assert.ok(policyNames.includes(`allow-gateway-workspace-node-${digest(revision.agentId)}`));
    for (const policy of policies) {
      save(policy);
    }
    // A sibling Agent's identically shaped policy must survive.
    const sibling = driver.manifest(
      "networking.k8s.io/v1",
      "NetworkPolicy",
      `allow-workspace-node-gateway-${digest("agent-sibling")}`,
      { namespaceId: revision.namespaceId, agentId: "agent-sibling" },
      target,
    );
    save(sibling);

    const trustName = `harness-trust-${digest(revision.agentId)}-rev-${digest(revision.id)}`;
    const trust = {
      ...driver.manifest(
        "v1",
        "ConfigMap",
        trustName,
        { ...ownership, servicePrincipalId: revision.servicePrincipalId, revisionId: revision.id },
        target,
      ),
      immutable: true,
      data: { "ca-bundle.pem": tls.caBundle },
    };
    save(trust);
    const siblingTrust = {
      ...driver.manifest(
        "v1",
        "ConfigMap",
        `harness-trust-${digest("agent-sibling")}-rev-${digest(revision.id)}`,
        { ...ownership, agentId: "agent-sibling", revisionId: revision.id },
        target,
      ),
      immutable: true,
      data: { "ca-bundle.pem": tls.caBundle },
    };
    save(siblingTrust);

    const deleted = [];
    const missing = (kind, name) =>
      Object.assign(new Error(`${kind} ${name} not found`), { code: 404 });
    const read = (kind) => async (request) => {
      const name = request.name ?? request.metadata?.name;
      const value = objects.get(key(kind, name));
      if (value === undefined) {
        throw missing(kind, name);
      }
      return structuredClone(value);
    };
    const remove = (kind) => async (request) => {
      const current = await read(kind)(request);
      assert.equal(request.namespace, namespace);
      assert.equal(request.body?.preconditions?.uid, current.metadata.uid);
      deleted.push(`${kind}/${request.name}`);
      objects.delete(key(kind, request.name));
      return {};
    };
    const core = {
      async listNamespace() {
        return { apiVersion: "v1", kind: "NamespaceList", items: [] };
      },
      readNamespace: read("Namespace"),
      async listNamespacedPod() {
        return { apiVersion: "v1", kind: "PodList", items: [] };
      },
    };
    for (const kind of [
      "ConfigMap",
      "Secret",
      "Service",
      "ServiceAccount",
      "PersistentVolumeClaim",
    ]) {
      core[`readNamespaced${kind}`] = read(kind);
      core[`deleteNamespaced${kind}`] = remove(kind);
    }
    driver.apiClients = Promise.resolve({
      core,
      apps: {
        readNamespacedDeployment: read("Deployment"),
        deleteNamespacedDeployment: remove("Deployment"),
      },
      networking: {
        readNamespacedNetworkPolicy: read("NetworkPolicy"),
        deleteNamespacedNetworkPolicy: remove("NetworkPolicy"),
      },
      objects: {
        read: async (object) => read(object.kind)(object),
      },
    });

    await driver.retireRevision(revision);
    assert.deepEqual(cleanupCalls, [revision.id]);
    assert.equal(
      objects.has(key("ConfigMap", trustName)),
      false,
      "retirement removes exact public trust",
    );
    assert.deepEqual(objects.get(key("ConfigMap", siblingTrust.metadata.name)), siblingTrust);
    assert.equal(objects.has(key("Deployment", gatewayName)), false);
    for (const name of policyNames) {
      assert.equal(objects.has(key("NetworkPolicy", name)), false, `${name} must be deleted`);
    }
    assert.deepEqual(objects.get(key("NetworkPolicy", sibling.metadata.name)), sibling);

    // A retried retirement finds nothing left to delete.
    const deletedOnce = deleted.length;
    await driver.retireRevision(revision);
    assert.equal(deleted.length, deletedOnce);
  });
}

// Finding 1127: the workspace-node ingress admitted every OpenShell supervisor in the
// namespace, so one Agent's supervisor reached another Agent's Gateway port.
test(
  "an OpenShell supervisor reaches only its own Agent's Gateway",
  checkOpenShellSupervisorGatewayIsolation,
);

// Finding 861: the Agent-scoped policies share one name per Agent and each revision
// applied its set additively, so after a revision left OpenShell the workspace-node
// pair kept selecting its new Gateway and admitting every supervisor Pod.
test(
  "activating a revision that leaves OpenShell deletes the Agent policies it no longer writes",
  checkOpenShellPolicyRetirement,
);

test(
  "activating an embedded revision deletes a dedicated predecessor's Gateway grants",
  checkDedicatedPredecessorPolicyRetirement,
);

// Two clusters: a dedicated Gateway lives in the control-plane Gateway namespace,
// an embedded one in the execution namespace. Activation trims only the namespace
// its own Gateway lives in.
test(
  "activation trims unwritten Agent policies only in its Gateway namespace",
  checkActivationPolicyNamespace,
);

test("a service-key exception requires the exact stored route and cannot survive a foreign replacement", async () => {
  const { driver, revision, namespace, objects, state, context, clients } = workspaceSetupFixture(
    false,
    true,
    undefined,
    {
      gatewayRouting: {
        ...gatewayRouting,
        public: { domains: [{ hostname: "*.previews.example.test", purpose: "sandbox" }] },
      },
    },
  );
  const name = `gateway-${digest(revision.agentId)}-sandbox`;
  const get = (kind) => objects.get(`${kind}:${namespace}:${name}`);
  const activate = () => driver.activateRevision(revision, context);
  state.ready = true;
  assert.equal((await driver.prepareRevision(revision, context)).ready, true);

  // The API server can store a different rule than Compute submitted. A
  // preview that points at the administrative port must never get an exemption.
  const create = clients.objects.create;
  clients.objects.create = async (body) => {
    const created = await create(body);
    if (body.kind === "HTTPRoute" && body.metadata.name === name) {
      get("HTTPRoute").spec.rules[0].backendRefs[0].port = 8080;
    }
    return created;
  };
  await assert.rejects(activate(), /does not match its service-key exception/);
  assert.equal(get("SecurityPolicy"), undefined);
  assert.equal(get("NetworkPolicy"), undefined);

  // An ambiguous response and a concurrent creator can both leave the
  // correct grant. Verify and retain it rather than undoing another pass.
  for (const statusCode of [503, 409]) {
    const policyKey = `SecurityPolicy:${namespace}:${name}`;
    objects.delete(policyKey);
    clients.objects.create = async (body) => {
      const created = await create(body);
      if (body.kind === "SecurityPolicy" && body.metadata.name === name) {
        get("SecurityPolicy").metadata.uid = `winning-policy-${statusCode}`;
        throw Object.assign(new Error("policy creation interrupted"), { statusCode });
      }
      return created;
    };
    await activate();
    assert.equal(get("SecurityPolicy").metadata.uid, `winning-policy-${statusCode}`);
  }
  objects.delete(`SecurityPolicy:${namespace}:${name}`);

  // A route replaced under the same name during policy creation cannot
  // inherit the exception. Kubernetes may also default the backend weight.
  clients.objects.create = async (body) => {
    const created = await create(body);
    if (body.kind === "SecurityPolicy" && body.metadata.name === name) {
      get("HTTPRoute").metadata.uid = "changed-during-publication";
    }
    return created;
  };
  await assert.rejects(activate(), /target changed during publication/);
  assert.equal(get("SecurityPolicy"), undefined);
  clients.objects.create = create;
  await activate();
  const route = get("HTTPRoute");
  assert.equal(get("SecurityPolicy").metadata.ownerReferences[0].uid, route.metadata.uid);
  route.spec.rules[0].backendRefs[0].weight = 1;
  await driver.prepareRevision(revision, context);
  assert.ok(get("SecurityPolicy"), "the API server's default weight preserves a valid exception");

  // A stale, name-based policy cannot follow a replacement owned by another
  // Agent. Revoke our grant, reject reconciliation and leave that route intact.
  route.metadata.uid = "replacement-uid";
  route.metadata.labels["openclaw.dev/agent"] = "foreign-agent";
  route.metadata.annotations["openclaw.dev/agent-id"] = "foreign-agent";
  await assert.rejects(activate(), /Refusing unowned Kubernetes HTTPRoute/);
  assert.equal(get("SecurityPolicy"), undefined);
  assert.equal(get("HTTPRoute").metadata.uid, "replacement-uid");
});

test("preview publication follows activation and withdrawal survives a partial stop", async () => {
  const routing = {
    ...gatewayRouting,
    public: { domains: [{ hostname: "*.previews.example.test", purpose: "sandbox" }] },
  };
  const { driver, revision, namespace, objects, state, context, clients } = workspaceSetupFixture(
    false,
    true,
    undefined,
    { gatewayRouting: routing },
  );
  const name = `gateway-${digest(revision.agentId)}`;
  const get = (kind, suffix = "") => objects.get(`${kind}:${namespace}:${name}${suffix}`);
  const preview = (kind) => get(kind, "-sandbox");
  state.ready = true;
  assert.equal((await driver.prepareRevision(revision, context)).ready, true);
  assert.equal(preview("HTTPRoute"), undefined, "a prepared revision is not yet serving");
  await driver.activateRevision(revision, context);

  // Re-preparing a serving revision keeps its working preview. An installation
  // upgraded from the old listener must withdraw that obsolete attachment,
  // even when the revision and Service UID have not changed.
  const serving = structuredClone(preview("HTTPRoute"));
  await driver.prepareRevision(revision, context);
  assert.deepEqual(preview("HTTPRoute"), serving);
  preview("HTTPRoute").spec.parentRefs[0].sectionName = "sandbox";
  await driver.prepareRevision(revision, context);
  for (const kind of ["HTTPRoute", "SecurityPolicy", "NetworkPolicy"]) {
    assert.equal(preview(kind), undefined, kind);
  }
  await driver.activateRevision(revision, context);
  const active = preview("HTTPRoute");
  assert.ok(active);
  assert.equal(active.spec.parentRefs[0].sectionName, "public");
  assert.equal(
    preview("NetworkPolicy").spec.podSelector.matchLabels["openclaw.dev/revision"],
    revision.id,
  );
  assert.ok(preview("SecurityPolicy"));

  // A candidate with an origin for another Agent fails during preparation.
  // The serving Deployment and all its public and private routes remain intact.
  const candidate = admitRevisionHarness(driver, {
    ...revision,
    id: "revision-routed-2",
    revision: 2,
    configuration: {
      ...revision.configuration,
      mcp: { apps: { sandboxOrigin: `https://agent-${"0".repeat(32)}.previews.example.test` } },
    },
  });
  const operator = get("HTTPRoute");
  const service = get("Service");
  await assert.rejects(driver.prepareRevision(candidate, context), /Compute-owned sandbox route/);
  assert.deepEqual(preview("HTTPRoute"), active);
  assert.deepEqual(get("HTTPRoute"), operator);
  assert.deepEqual(get("Service"), service);

  // Simulate a finalizer retaining the route after DELETE, then a retry once
  // Kubernetes has removed it. The policy and ingress grant must outlive it.
  const remove = clients.objects.delete;
  clients.objects.delete = async (...args) => {
    const [object] = args;
    if (object.kind === "HTTPRoute" && object.metadata.name === active.metadata.name) {
      assert.deepEqual(args[6].preconditions, {
        uid: active.metadata.uid,
        resourceVersion: active.metadata.resourceVersion,
      });
      return;
    }
    return remove(...args);
  };
  await assert.rejects(driver.stopRevision(revision), /still being withdrawn/);
  assert.ok(preview("SecurityPolicy"));
  assert.ok(preview("NetworkPolicy"));
  assert.ok(get("Service"));
  objects.delete(`HTTPRoute:${namespace}:${name}-sandbox`);
  // Garbage collection can win the race after Compute reads the policy.
  // Confirm absence and finish this stop without consuming another retry.
  clients.objects.delete = async (...args) => {
    const [object] = args;
    if (object.kind === "SecurityPolicy" && object.metadata.name === active.metadata.name) {
      objects.delete(`SecurityPolicy:${namespace}:${name}-sandbox`);
      throw Object.assign(new Error("policy already collected"), { statusCode: 404 });
    }
    return remove(...args);
  };
  await driver.stopRevision(revision);
  assert.equal(preview("SecurityPolicy"), undefined);
  assert.equal(preview("NetworkPolicy"), undefined);
  assert.equal(get("Service"), undefined);
});

for (const cleanup of ["stopRevision", "retireRevision"]) {
  test(`${cleanup} removes the shared Gateway after an Embedded candidate only prepares`, async () => {
    const { driver, revision, namespace, objects, state, context } = workspaceSetupFixture(true);
    const name = `gateway-${digest(revision.agentId)}`;
    const get = (kind) => objects.get(`${kind}:${namespace}:${name}`);
    state.ready = true;
    await driver.prepareRevision(revision, context);
    await driver.activateRevision(revision, context);
    const serving = structuredClone(get("HTTPRoute"));
    assert.ok(serving);
    const candidate = admitRevisionHarness(driver, {
      ...revision,
      id: "revision-routed-2",
      revision: revision.revision + 1,
    });
    await driver.prepareRevision(candidate, context);
    assert.deepEqual(get("HTTPRoute"), serving);
    await driver[cleanup](revision);
    await driver[cleanup](candidate);
    for (const kind of ["Deployment", "Service", "HTTPRoute"]) {
      assert.equal(get(kind), undefined, kind);
    }
  });
}

for (const interrupted of ["Service", "HTTPRoute"]) {
  test(`an interrupted Embedded cutover at the ${interrupted} closes Dedicated enrollment and permits cleanup`, async () => {
    const { driver, revision, namespace, objects, state, context, clients } =
      workspaceSetupFixture(false);
    const name = `gateway-${digest(revision.agentId)}`;
    const get = (kind, suffix = "") => objects.get(`${kind}:${namespace}:${name}${suffix}`);
    state.ready = true;
    await driver.prepareRevision(revision, context);
    await driver.activateRevision(revision, context);
    const embedded = workspaceSetupFixture(true);
    const candidate = admitRevisionHarness(driver, {
      ...embedded.revision,
      id: "revision-routed-2",
      revision: revision.revision + 1,
    });
    await driver.prepareRevision(candidate, embedded.context);
    assert.ok(get("SecurityPolicy", "-node"));
    const patch = clients.objects.patch;
    const update = clients.core.patchNamespacedService;
    const interrupt = () => {
      throw new Error("cutover interrupted");
    };
    if (interrupted === "Service") {
      clients.core.patchNamespacedService = (request) =>
        request.name === name ? interrupt() : update(request);
    } else {
      clients.objects.patch = (body) =>
        body.kind === "HTTPRoute" && body.metadata.name === name ? interrupt() : patch(body);
    }
    await assert.rejects(
      driver.activateRevision(candidate, embedded.context),
      /cutover interrupted/,
    );
    assert.equal(
      get("Deployment").metadata.annotations["openclaw.dev/agent-revision-id"],
      candidate.id,
    );
    assert.equal(get("HTTPRoute", "-node"), undefined);
    assert.equal(get("SecurityPolicy", "-node"), undefined);
    assert.equal(get("HTTPRoute"), undefined);
    // Exercise both sides of the Service handoff. Neither cleanup may
    // depend on the other revision getting another turn.
    const order = interrupted === "Service" ? [revision, candidate] : [candidate, revision];
    for (const stopped of order) {
      await driver.stopRevision(stopped);
    }
    assert.equal(get("Service"), undefined);
    assert.equal(get("Deployment"), undefined);
  });
}

test("removing previews preserves the serving revision until cutover and fences stale stops", async () => {
  const before = workspaceSetupFixture(false, true, undefined, {
    gatewayRouting: {
      ...gatewayRouting,
      public: { domains: [{ hostname: "*.previews.example.test", purpose: "sandbox" }] },
    },
  });
  const { revision, namespace, objects, context } = before;
  const name = `gateway-${digest(revision.agentId)}`;
  const get = (kind, suffix = "") => objects.get(`${kind}:${namespace}:${name}${suffix}`);
  before.state.ready = true;
  assert.equal((await before.driver.prepareRevision(revision, context)).ready, true);
  await before.driver.activateRevision(revision, context);
  const preview = get("HTTPRoute", "-sandbox");
  const service = get("Service");
  assert.ok(preview);
  assert.ok(service.spec.ports.some(({ name }) => name === "sandbox"));

  // Restart the controller against the same cluster without the preview domain.
  // Preparation must leave the serving predecessor's routes and Service alone.
  const after = workspaceSetupFixture(false);
  after.driver.apiClients = before.driver.apiClients;
  after.state.ready = true;
  const successor = admitRevisionHarness(after.driver, {
    ...revision,
    id: "revision-routed-2",
    revision: 2,
  });
  const operator = get("HTTPRoute");
  await after.driver.prepareRevision(successor, context);
  assert.deepEqual(get("HTTPRoute", "-sandbox"), preview);
  assert.deepEqual(get("HTTPRoute"), operator);
  assert.deepEqual(get("Service"), service);
  // Server-side apply can retain a port that another manager also owns.
  // Keep the preview withdrawn and refuse cutover until the conflict is resolved.
  const applyService = before.clients.core.patchNamespacedService;
  before.clients.core.patchNamespacedService = async (request) => {
    if (request.name !== name) {
      return applyService(request);
    }
    const body = structuredClone(request.body);
    body.spec.ports.push(service.spec.ports.find((port) => port.name === "sandbox"));
    return applyService({ ...request, body });
  };
  await assert.rejects(after.driver.activateRevision(successor, context), /Gateway Service ports/);
  assert.equal(get("HTTPRoute", "-sandbox"), undefined);
  before.clients.core.patchNamespacedService = applyService;
  await after.driver.activateRevision(successor, context);
  for (const kind of ["HTTPRoute", "SecurityPolicy", "NetworkPolicy"]) {
    assert.equal(get(kind, "-sandbox"), undefined, kind);
  }
  const current = get("Service");
  assert.equal(current.metadata.uid, service.metadata.uid);
  assert.equal(
    current.spec.ports.some(({ name }) => name === "sandbox"),
    false,
  );
  assert.equal(
    get("HTTPRoute").metadata.annotations["openclaw.dev/agent-revision-id"],
    successor.id,
  );

  // The successor's Deployment can disappear before a delayed stop of the
  // predecessor retries. Its shared Service still belongs to the successor.
  objects.delete(`Deployment:${namespace}:${name}`);
  await after.driver.stopRevision(revision);
  assert.deepEqual(get("Service"), current);
  assert.ok(get("HTTPRoute"));
});

test(
  "retirement preserves active storage and node routing and deletes exact owned UIDs",
  checkGatewayRetirement,
);

test(
  "only the ordinary embedded Gateway gets the Pod-local recovery key",
  checkEmbeddedGatewayRecoveryKey,
);

for (const embedded of [true, false]) {
  test(`Kubernetes ${embedded ? "embedded" : "dedicated"} setup stays private and retains only its completion guard`, async () => {
    const { driver, revision, objects, records, state, setup, context } =
      workspaceSetupFixture(embedded);
    const pending = await driver.prepareRevision(revision, context);
    assert.equal(pending.ready, false);
    const secret = [...objects.values()].find(
      ({ kind, metadata }) => kind === "Secret" && metadata.name.startsWith("workspace-setup-"),
    );
    assert.deepEqual(JSON.parse(Buffer.from(secret.data["setup.json"], "base64")), setup);
    const gateway = [...objects.values()].find(
      ({ kind, metadata }) => kind === "Deployment" && metadata.name.startsWith("gateway-"),
    );
    const harness = [...objects.values()].find(
      ({ kind, metadata }) => kind === "Deployment" && metadata.name.startsWith("agent-"),
    );
    const pod = (embedded ? gateway : harness).spec.template.spec;
    if (!embedded) {
      const gatewayPod = gateway.spec.template.spec;
      assert.equal(
        gatewayPod.initContainers.some(({ name }) => name === "initialize-workspace"),
        false,
      );
      assert.equal(
        gatewayPod.volumes.some(({ name }) => name === "shared-workspace"),
        false,
      );
      assert.equal(containerProgram(gatewayPod.containers[0]).includes(setup.id), false);
    }
    const initializer = pod.initContainers.find(({ name }) => name === "initialize-workspace");
    assert.equal(initializer.image, driver.options.images.gateway);
    assert.deepEqual(initializer.resources, driver.options.resources.gateway);
    for (const container of [initializer, gateway.spec.template.spec.containers[0]]) {
      assert.deepEqual(
        container.env.filter(({ name }) => name === "OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF"),
        [{ name: "OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF", value: "1" }],
      );
    }
    // Container restarts do not rerun initContainers; the workspace owner checks its marker.
    assert.equal(containerProgram(pod.containers[0]).includes(setup.id), true);
    assert.equal(
      initializer.volumeMounts.find(({ name }) => name === "workspace-setup").readOnly,
      true,
    );
    assert.equal(
      pod.containers[0].volumeMounts.some(({ name }) => name === "workspace-setup"),
      false,
    );
    const durable = initializer.volumeMounts.find(
      ({ mountPath }) =>
        mountPath === (embedded ? "/home/node/.openclaw/workspace" : "/home/node/workspace"),
    );
    assert.equal(durable.subPath, "workspace");
    assert.ok(pod.volumes.find(({ name }) => name === durable.name).persistentVolumeClaim);
    for (const object of records.filter(({ kind }) => kind !== "Secret")) {
      assert.equal(JSON.stringify(object).includes(setup.files["AGENTS.md"]), false);
      // Compressed programs would hide document bytes from the plain-text check.
      for (const container of object.spec?.template?.spec?.containers ?? []) {
        if (container.args?.[0] === nodeProgramArguments("")[0]) {
          assert.equal(containerProgram(container).includes(setup.files["AGENTS.md"]), false);
        }
      }
    }
    if (!embedded) {
      const harness = [...objects.values()].find(
        ({ kind, metadata }) => kind === "Deployment" && metadata.name.startsWith("agent-"),
      );
      // The actual command sent to either Kubernetes or an external Sandbox carries only identity.
      const program = containerProgram(harness.spec.template.spec.containers[0]);
      assert.equal(program.includes(setup.id), true);
      assert.equal(program.includes(setup.files["AGENTS.md"]), false);
    }
    state.ready = true;
    assert.equal((await driver.prepareRevision(revision, context)).ready, true);
    const completed = JSON.parse(
      Buffer.from(
        objects.get(`Secret:${secret.metadata.namespace}:${secret.metadata.name}`).data[
          "setup.json"
        ],
        "base64",
      ),
    );
    assert.equal(completed.completed, true);
    assert.equal(Object.hasOwn(completed, "files"), false);
    // Lost acknowledgement retries the old pending context without rehydrating discarded bytes.
    const before = records.filter(({ kind }) => kind === "Secret").length;
    assert.equal((await driver.prepareRevision(revision, context)).ready, true);
    assert.equal(records.filter(({ kind }) => kind === "Secret").length, before);
    await driver.retireRevision(revision);
    await driver.deleteAgentRuntimeCredentials({
      namespace: tenant,
      agent: { id: revision.agentId, namespaceId: tenant.id, executionMode: revision.harness.mode },
    });
    assert.equal(objects.has(`Secret:${secret.metadata.namespace}:${secret.metadata.name}`), false);
  });
}

for (const embedded of [true, false]) {
  test(`an adopted split-layout namespace hosts the ${embedded ? "embedded" : "dedicated"} Gateway and Harness`, () =>
    checkAdoptedSplitLayoutPlacement(embedded));
}

test(
  "the production example sizes dedicated Gateway and Harness containers from measured use",
  checkProductionExampleWorkloadResources,
);

test(
  "rendered exec arguments and environment values stay within the per-string budget",
  checkRenderedExecStringBudget,
);

test(
  "the program loader runs a program above the exec argument limit as node -e would",
  {
    skip: process.platform !== "linux" && "MAX_ARG_STRLEN is a Linux limit.",
  },
  checkLinuxProgramLoader,
);

test(
  "dedicated Codex refuses a caller-selected hook callback before provisioning",
  checkCallerSelectedHookRefusal,
);

test(
  "Kubernetes workspace setup rejects foreign identities and unsupported storage before delivery",
  checkWorkspaceSetupInputRefusals,
);

test(
  "Kubernetes workspace setup redacts backend failures and refuses foreign private delivery",
  checkPrivateWorkspaceDeliveryRefusals,
);

// A private Secret write that the API server answers with 429 or 5xx clears by itself, so it
// must surface as a transient Kubernetes API failure: the worker then waits within the
// convergence deadline instead of spending its attempt budget. A 403 never clears by itself
// (an RBAC grant, admission policy or quota refuses it), so it surfaces as the refusal the
// worker fails at once (finding 1770). Other answers keep the redacted delivery error. Each
// way the status and Status reason stay visible to diagnostics, while the client error, whose
// message and body echo the submitted Secret, stays behind. A Secret that already exists is
// replaced instead of created; that write is classified the same way. The execution release
// key Secret is immutable, so it is only ever created (finding 2266).
for (const embedded of [true, false]) {
  test(`Kubernetes ${embedded ? "embedded" : "dedicated"} private Secret writes classify API answers without echoing Secret data`, () =>
    checkPrivateSecretWriteApiAnswers(embedded));
}

// More ways a private Secret write can end. A connection that breaks while the write is
// sent (EPIPE, or ECONNABORTED for a socket the local kernel aborted) never got an answer
// from the API server, so it is transient like a refused connection. A write still unanswered
// at the request deadline is transient too, and diagnostics name the timeout. An owner that
// cancels the pass while the write is in flight gets its own cancellation back, as from every
// other Kubernetes call, not the delivery error that would read as an unavailable dependency.
for (const embedded of [true, false]) {
  test(`Kubernetes ${embedded ? "embedded" : "dedicated"} private Secret writes keep broken connections and timeouts transient and cancellations intact`, (context) =>
    checkPrivateSecretWriteTransportFailures(context, embedded));
}

// A request timeout outside any preparation stage names the timeout, not its cause: the
// deadline's DOMException carries TIMEOUT_ERR (code 23), which once read as an HTTP status and
// logged KUBERNETES_API_REJECTED status 23 (finding 1386). A real API refusal keeps its status.
test(
  "Kubernetes preparation diagnostics name a request timeout and keep real API statuses",
  checkPreparationTimeoutAndApiStatuses,
);

// The Agent Gateway's transient failure is classified already, and its cause is the Gateway's
// socket error: the diagnostic names the Gateway instead of walking on to that cause, which
// once logged KUBERNETES_API_UNAVAILABLE "The Kubernetes API server is unreachable." for a
// refused Gateway route (finding 1391). The pass still rethrows the same error, so the worker
// keeps retrying it within the deadline.
test(
  "Kubernetes preparation diagnostics name the Agent Gateway for its own transient failure",
  checkPreparationGatewayFailure,
);

for (const embedded of [true, false]) {
  test(`Kubernetes ${embedded ? "embedded" : "dedicated"} failed workspace initialization reports safe evidence and retains retry content`, () =>
    checkWorkspaceInitializerRetryEvidence(embedded));
}

for (const embedded of [true, false]) {
  test(`Kubernetes ${embedded ? "embedded" : "dedicated"} initializer failure preserves SDK Date evidence and missing-time fallback`, () =>
    checkWorkspaceInitializerTimestamps(embedded));
}

for (const method of /** @type {const} */ (["api_key", "codex_pat"])) {
  test(`dedicated ${method} preparation shares the tenant namespace while separating Gateway state and credentials`, () =>
    checkDedicatedModelCredentialPreparation(method));
}

for (const embedded of [true, false]) {
  test(`Kubernetes ${embedded ? "embedded" : "dedicated"} stop removes the stopped revision's credential copies and snapshots`, () =>
    checkStoppedRevisionCredentialCleanup(embedded));
}

test(
  "dedicated Harness Service selector satisfies the gateway policy during cutover",
  checkDedicatedHarnessServiceCutover,
);

test(
  "delayed Gateway writes cannot replace a successor or disable its Service",
  checkGatewayWriteRaces,
);

// Agent-scoped policies have one name per Agent. Preparing a successor must not
// point them only at its own revision while the predecessor still serves. The
// worker keeps an embedded predecessor serving; it stops a dedicated one first,
// but the driver must not depend on that ordering.
for (const embedded of [true, false]) {
  test(`${embedded ? "embedded" : "dedicated"} successor preparation keeps the serving predecessor's grants`, () =>
    checkServingPredecessorGrants(embedded));
}

test(
  "dedicated Harness deactivation still closes pre-upgrade Service selectors",
  checkLegacyHarnessServiceDeactivation,
);

test(
  "an upgraded controller keeps an active Codex revision's earlier plugin-runtime ConfigMap",
  retainEarlierCodexPluginRuntimeConfigMap,
);

test(
  "Gateway rejects missing delivery, foreign Sources, and reserved bindings",
  checkGatewayCredentialBindings,
);

test(
  "Gateway credential staging refuses aggregate Secret data above 1 MiB",
  checkGatewayCredentialAggregateLimit,
);

test(
  "shared tenant preparation waits for missing infrastructure and rejects a foreign owner",
  checkSharedTenantPreparationOwnership,
);

for (const predecessorRuntime of ["Deployment", "terminating Pod"]) {
  test(`embedded cutover retains dedicated predecessor credentials while its ${predecessorRuntime} survives`, () =>
    checkSurvivingDedicatedPredecessor(predecessorRuntime));
}

for (const embedded of [true, false]) {
  for (const surviving of ["Deployment", "HTTPRoute"]) {
    test(`retiring ${embedded ? "embedded" : "dedicated"} preserves other-mode runtime with surviving ${surviving}`, () =>
      checkOtherModeRuntimeRetirement(embedded, surviving));
  }
}

for (const embedded of [true, false]) {
  test(`fixture ${embedded ? "embedded" : "dedicated"} Pods consume model credentials from their own namespace`, () =>
    checkPodModelCredentialPlacement(embedded));
}

test(
  "runtime image provenance survives missing metadata but never crosses Pod or image identity",
  checkRuntimeImageProvenance,
);

// This checks the native document rendered by Compute, not live Slack delivery.
test(
  "gateway configuration preserves Slack reply modes and native overrides",
  preserveSlackReplyModesAndNativeOverrides,
);

test(
  "ordinary workload templates carry the network profile only outside the Deployment selector",
  checkWorkloadTemplateProfiles,
);

test(
  "deployment readiness requires the ordinary network profile on the Pod template",
  checkProfileReadiness,
);

test("every allow policy requires an explicit approved network profile", () => {
  const driver = profileNetworkDriver();
  const dedicated = profileNetworkRevision(driver, "dedicated");
  const embedded = profileNetworkRevision(driver, "embedded");
  const execution = { name: kubernetesNamespaceName(tenant.id), plane: "execution" };
  const control = { name: kubernetesNamespaceName(tenant.id), plane: "control" };
  const ownership = { namespaceId: tenant.id };
  // Each generated policy is paired with the revision whose workloads it scopes.
  const sources = [
    ...driver.networkPolicies(ownership, execution).map((policy) => [policy, dedicated]),
    [driver.workspaceNodeNetworkPolicy(ownership, execution), dedicated],
    ...driver
      .agentNetworkPolicies(dedicated, execution)
      .map(({ resource }) => [resource, dedicated]),
    ...driver.agentNetworkPolicies(embedded, execution).map(({ resource }) => [resource, embedded]),
    [driver.agentAuthenticationNetworkPolicy(dedicated, execution), dedicated],
  ];
  const d = digest(dedicated.agentId);
  const e = digest(embedded.agentId);
  const expected = [
    `${execution.name}/default-deny`,
    `${execution.name}/allow-dns`,
    `${execution.name}/allow-gateway-ingress`,
    `${execution.name}/allow-node-gateway`,
    `${control.name}/allow-gateway-agent-${d}`,
    `${execution.name}/allow-agent-runtime-${d}`,
    `${execution.name}/allow-plugin-status-proxy-${d}`,
    `${control.name}/allow-plugin-status-gateway-${d}`,
    `${execution.name}/allow-plugin-status-agent-${d}`,
    `${execution.name}/allow-agent-runtime-${e}`,
    `${execution.name}/allow-plugin-status-proxy-${e}`,
    `${execution.name}/allow-agent-auth-${d}`,
  ];
  const checked = [];
  let workloadPeers = 0;
  for (const [policy, revision] of sources) {
    const key = `${policy.metadata.namespace}/${policy.metadata.name}`;
    assert.equal(checked.includes(key), false, `${key} must be generated once`);
    checked.push(key);
    const selector = policy.spec.podSelector;
    if (policy.metadata.name === "default-deny") {
      assert.deepEqual(selector, {});
      continue;
    }
    if (policy.metadata.name === "allow-node-gateway") {
      assert.deepEqual(selector.matchExpressions, [
        {
          key: ORDINARY_PROFILE_LABEL,
          operator: "In",
          values: [ORDINARY_PROFILE, "provider-fenced-v1"],
        },
      ]);
    } else {
      assert.equal(
        selector.matchLabels?.[ORDINARY_PROFILE_LABEL],
        ORDINARY_PROFILE,
        `${key} must select only the ordinary profile`,
      );
    }
    // The generated ordinary workload for the selected role receives the grant; the
    // same Pod with a missing, empty, or unknown profile receives none.
    const role =
      selector.matchLabels["openclaw.dev/workload-role"] ??
      (revision.harness.mode === "embedded" ? "gateway" : "agent");
    const labels = profileNetworkWorkload(driver, revision, role).spec.template.metadata.labels;
    assert.equal(selectorMatches(selector, labels), true, `${key} must select its workload`);
    for (const profile of UNAPPROVED_PROFILES) {
      assert.equal(selectorMatches(selector, withProfile(labels, profile)), false, key);
    }
    for (const rule of [...(policy.spec.ingress ?? []), ...(policy.spec.egress ?? [])]) {
      for (const peer of [...(rule.from ?? []), ...(rule.to ?? [])]) {
        const peerLabels = peer.podSelector?.matchLabels;
        if (peerLabels?.["openclaw.dev/workload-role"] === undefined) {
          continue;
        }
        workloadPeers += 1;
        assert.equal(peerLabels[ORDINARY_PROFILE_LABEL], ORDINARY_PROFILE, `${key} peer`);
        assert.equal(peerLabels["openclaw.dev/namespace"], tenant.id, `${key} peer`);
        assert.ok(
          [execution.name, control.name].includes(
            peer.namespaceSelector.matchLabels["kubernetes.io/metadata.name"],
          ),
          `${key} peer namespace`,
        );
      }
    }
  }
  // An explicit list, not a count: a new or removed policy must be classified here.
  assert.deepEqual([...checked].sort(), [...expected].sort());
  // Gateway->Harness transport and plugin status, in both directions.
  assert.equal(workloadPeers, 4);
  // Dependency peers stay profile-free: they select platform Pods, not tenant workloads.
  const dns = driver
    .networkPolicies(ownership, execution)
    .find((policy) => policy.metadata.name === "allow-dns");
  assert.deepEqual(dns.spec.egress[0].to, [
    {
      namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } },
      podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
    },
  ]);
  const runtime = sources.find(
    ([policy]) => policy.metadata.name === `allow-agent-runtime-${d}`,
  )[0];
  assert.deepEqual(runtime.spec.egress[1].to[0].podSelector.matchLabels, { app: "repository" });
  assert.deepEqual(runtime.spec.egress[1].ports, [{ protocol: "TCP", port: 8443 }]);
});

test(
  "the sandbox preview ingress grant selects only the serving revision and ordinary profile",
  checkSandboxPreviewIngressProfile,
);

test(
  "ordinary embedded and dedicated policy callers retain exact model and Harness routes",
  checkExactModelAndHarnessRoutes,
);

// A SandboxDriver that provisions the Harness fences its general egress
// (OpenShell's workload policy has `egress: []`). Compute adds only the exact
// workspace-node route required by the regular Agent workflow.
test("SandboxDriver Harness Pods get transport ingress and only workspace-node egress", () => {
  const options = routedOptions({
    network: { pluginStatusProxySourceCidrs: ["192.0.2.20/32"] },
    runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    servicePrincipalCredentials: {
      mode: "projectedServiceAccountToken",
      audience: "openclaw-controller",
      expirationSeconds: 900,
    },
  });
  const driver = new KubernetesComputeDriver(options, {
    sandboxDriver: { id: "sandbox-provider", async provisionHarness() {} },
  });
  // Repository credentials are unsupported with a SandboxDriver.
  const { repositoryCredentials: _unsupported, ...dedicated } = profileNetworkRevision(
    driver,
    "dedicated",
  );
  const revision = { ...dedicated, sandboxDriverId: "sandbox-provider" };
  const execution = { name: kubernetesNamespaceName(tenant.id), plane: "execution" };
  const control = { name: kubernetesNamespaceName(tenant.id), plane: "control" };
  const ordinaryAgent = profileNetworkWorkload(driver, revision, "agent");
  const { labels: harness } = driver.harnessLaunch({
    name: ordinaryAgent.metadata.name,
    ownership: {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      revisionId: revision.id,
      servicePrincipalId: revision.servicePrincipalId,
    },
    image: driver.options.images.agent,
    serviceAccountName: ordinaryAgent.spec.template.spec.serviceAccountName,
    environment: {},
    loggingLevel: "info",
    auth: preparedAuth(driver, execution.name, false),
    program: { kind: "codex-app-server" },
    owner: "sandbox",
  });
  assert.equal(harness[ORDINARY_PROFILE_LABEL], "provider-fenced-v1");
  const gatewayLabels = profileNetworkWorkload(driver, revision, "gateway").spec.template.metadata
    .labels;
  const policies = [
    ...driver.networkPolicies({ namespaceId: tenant.id }, execution),
    driver.workspaceNodeNetworkPolicy({ namespaceId: tenant.id }, execution),
    ...driver.agentNetworkPolicies(revision, execution).map(({ resource }) => resource),
    ...driver
      .agentNetworkPolicies(revision, execution, { anyRevision: true })
      .map(({ resource }) => resource),
  ].filter((policy) => policy.metadata.namespace === execution.name);
  const selecting = policies.filter((policy) => selectorMatches(policy.spec.podSelector, harness));
  for (const policy of selecting) {
    if (policy.metadata.name === "allow-node-gateway") {
      assert.equal(policy.spec.egress.length, 1);
    } else {
      assert.deepEqual(
        policy.spec.egress ?? [],
        [],
        `${policy.metadata.name} must not grant general provider-fenced Harness egress`,
      );
    }
  }
  assert.ok(
    selecting.some((policy) => policy.metadata.name === "allow-node-gateway"),
    "the Harness keeps its workspace-node enrollment route",
  );
  // Compute must not issue an authentication egress grant for a fenced Harness.
  assert.throws(
    () => driver.agentAuthenticationNetworkPolicy(revision, execution),
    /approved model egress policy/,
  );
  // The Gateway still reaches the Harness transport in both directions.
  const runtime = selecting.find(
    (policy) => policy.metadata.name === `allow-agent-runtime-${digest(revision.agentId)}`,
  );
  assert.ok(runtime, "the Harness keeps its Gateway transport ingress");
  assert.deepEqual(runtime.spec.policyTypes, ["Ingress"]);
  assert.equal(selectorMatches(runtime.spec.ingress[0].from[0].podSelector, gatewayLabels), true);
  const gatewayEgress = driver
    .agentNetworkPolicies(revision, execution)
    .map(({ resource }) => resource)
    .find((policy) => policy.metadata.name === `allow-gateway-agent-${digest(revision.agentId)}`);
  assert.equal(gatewayEgress.metadata.namespace, control.name);
  assert.equal(selectorMatches(gatewayEgress.spec.egress[0].to[0].podSelector, harness), true);
  // An ordinary-profile Pod of this revision gains nothing from the fenced grants.
  assert.equal(
    selectorMatches(runtime.spec.podSelector, {
      ...harness,
      [ORDINARY_PROFILE_LABEL]: ORDINARY_PROFILE,
    }),
    false,
  );
});

test(
  "ordinary network profile selectors remain detached across caller results",
  checkDetachedProfileSelectors,
);

// Finding 2268: when preparation or activation fails after the lifecycle start and the lifecycle
// cleanup fails too, the operation's own failure stays first, so the worker classifies the
// deployment by it. Activation used to throw the cleanup failure in its place. A Kubernetes API
// outage inside stays transient, as it does alone, so the worker keeps waiting for it.
test(
  "Kubernetes preparation and activation keep their own failure first when the lifecycle cleanup also fails",
  checkLifecycleCleanupFailurePrecedence,
);

for (const embedded of [true, false]) {
  test(`${embedded ? "embedded" : "dedicated"} preparation keeps pre-profile namespace grants for every Agent`, () =>
    checkPreProfileNamespaceGrants(embedded));
}

test(
  "dedicated preparation keeps a profiled workspace-node policy narrowed",
  checkWorkspaceNodePolicyNarrowing,
);

test(
  "embedded preparation keeps model egress for a serving pre-profile Gateway until activation",
  checkPreProfileEmbeddedModelEgress,
);

// Upgrade: a revision was prepared and activated before the explicit profile
// existed, so its serving Gateway template lacks the label. Preparing the next
// revision must still converge without touching the serving Gateway (or, for a
// dedicated Agent, the stable Agent Service): both topologies observe it
// without the profile requirement and only activation replaces it.
for (const embedded of [true, false]) {
  test(`${embedded ? "embedded" : "dedicated"} upgrade prepares a successor while a pre-profile Gateway serves`, () =>
    checkPreProfileGatewayUpgrade(embedded));
}

// A first embedded deploy that never became ready (for example rejected model
// auth) leaves an unready Gateway behind an inactive Service while workspace
// setup is still pending. The next deploy must repair it with its own template
// rather than wait on the failed predecessor until the convergence deadline.
test(
  "embedded redeploy repairs a never-served unready Gateway while workspace setup is pending",
  checkNeverServedGatewayRepair,
);

// A provider without a workspace initializer is refused before the native workspace-path
// rule, which would otherwise name a path that provider never uses.
test(
  "Kubernetes refuses initial workspace files for a Sandbox without an initializer before the path rule",
  checkSandboxWorkspaceSetupRefusals,
);

// Finding 1144: a `Main` roster entry is OpenClaw's main Agent, so embedded setup writes to
// its workspace, not to agents.defaults.workspace.
test(
  "Kubernetes embedded setup uses a Main roster entry's workspace",
  checkEmbeddedMainRosterWorkspace,
);

test(
  "Gateway tool policy is checked at Configuration save and at Agent admission for every topology",
  checkGatewayToolPolicyAdmission,
);

test(
  "an active revision whose workspace node lost file-transfer to plugins.enabled false keeps its maintenance passes",
  checkWorkspaceNodePolicyMaintenance,
);

test(
  "an active embedded revision whose stored Gateway tool policy predates the rule keeps its maintenance passes",
  checkStoredGatewayToolPolicyMaintenance,
);
test("Namespace provider routing grants exact revision ingress peers and retires predecessor grants", async () => {
  let missing;
  let wrongOwner = false;
  const driver = new KubernetesComputeDriver(
    options({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
      network: { ...options().network, providerHarness: { mode: "namespace", port: 8080 } },
    }),
    {
      sandboxDriver: {
        id: "namespace-provider",
        implementation: "example-provider",
        async harnessEndpoint() {
          throw new Error("Policy rendering must not discover an endpoint");
        },
        async harnessPeerLabels({ revision }) {
          if (missing === "all" || missing === revision.id) {
            return undefined;
          }
          return {
            "openclaw.dev/namespace": revision.namespaceId,
            "openclaw.dev/agent": wrongOwner ? "another-agent" : revision.agentId,
            "openclaw.dev/revision": revision.id,
            "openclaw.dev/workload-role": "agent",
          };
        },
        async cleanup() {},
      },
    },
  );
  driver.apiClients = Promise.resolve({ objects: {} });
  const revision = routedRevision(driver, providerObservation.namespaceProviderRevisionOverrides);
  const namespace = { name: kubernetesNamespaceName(revision.namespaceId), plane: "control" };
  const render = async (preparation) =>
    (await driver.agentNetworkPoliciesWithPeers(revision, namespace, preparation)).find(
      ({ resource }) =>
        resource.metadata.name === `allow-gateway-agent-${digest(revision.agentId)}`,
    ).resource.spec.egress;
  /** @type {unknown} */
  const grants = await render({ predecessorRevisionId: "old-revision" });
  providerObservation.checkNamespaceProviderGrants(grants, namespace.name, revision.agentId);
  assert.equal((await render()).length, 1, "activation removes the predecessor grant");
  missing = revision.id;
  // The predecessor alone cannot authorize switching the Gateway to the candidate.
  await assert.rejects(
    render({ predecessorRevisionId: "old-revision", requireHarnessPeer: true }),
    /candidate Harness network peer/,
  );
  missing = "all";
  assert.deepEqual(
    await render(),
    [],
    "missing workloads must never emit an unrestricted empty peer",
  );
  missing = undefined;
  wrongOwner = true;
  await assert.rejects(render(), /exact revision/);
});

test("channel callbacks use only the active revision and withdraw when the domain disappears", async (t) => {
  const { driver, revision, namespace, objects, context, domains } = callbackGatewayFixture(t);
  const configuration = {
    ...revision.configuration,
    channels: { other: {}, example: {}, slack: {} },
  };
  assert.throws(
    () =>
      driver.validateConfiguration({
        ...configuration,
        channels: { other: {}, conflict: {} },
      }),
    /unique literal callback path/,
  );
  const active = admitRevisionHarness(driver, { ...revision, configuration });
  assert.throws(
    () => driver.admitRevision({ ...active, gatewayManagedMode: false }),
    /gatewayManagedMode/,
  );
  const name = `gateway-${digest(active.agentId)}`;
  const get = (kind, target = name + "-channels") => objects.get(`${kind}:${namespace}:${target}`);
  assert.equal((await driver.prepareRevision(active, context)).ready, true);
  assert.equal(get("HTTPRoute"), undefined);
  const snapshot = get("ConfigMap", name + "-rev-" + digest(active.id));
  const rendered = JSON.parse(snapshot.data["openclaw.json"]);
  assert.deepEqual(rendered.channels.example, configuration.channels.example);
  assert.deepEqual(rendered.channels.other, configuration.channels.other);
  await driver.activateRevision(active, context);
  const route = get("HTTPRoute");
  assert.deepEqual(route.spec.hostnames, [domains[0].hostname]);
  assert.equal(route.spec.parentRefs[0].sectionName, "public");
  assert.equal(route.spec.rules.length, 2);
  const [rule, other] = route.spec.rules;
  assert.equal(
    other.matches[0].path.value,
    `/namespaces/${active.namespaceId}/agents/${active.agentId}/channels/other`,
  );
  assert.equal(other.filters[0].urlRewrite.path.replaceFullPath, "/events");
  assert.deepEqual(other.backendRefs, rule.backendRefs);
  assert.deepEqual(rule.matches, [
    {
      method: "POST",
      path: {
        type: "Exact",
        value: `/namespaces/${active.namespaceId}/agents/${active.agentId}/channels/example`,
      },
    },
  ]);
  const [rewrite, headers] = rule.filters;
  assert.deepEqual(rewrite.urlRewrite.path, {
    type: "ReplaceFullPath",
    replaceFullPath: "/api/messages",
  });
  for (const header of ["cookie", "x-api-key", "x-occ-identity", "forwarded"]) {
    assert.ok(headers.requestHeaderModifier.remove.includes(header));
  }
  assert.ok(!headers.requestHeaderModifier.remove.includes("authorization"));
  const [backend] = rule.backendRefs;
  assert.equal(backend.port, driver.options.network.gatewayPort);
  assert.equal(get("Service", backend.name).spec.selector["openclaw.dev/revision"], active.id);
  assert.equal(get("SecurityPolicy").metadata.ownerReferences[0].uid, route.metadata.uid);
  assert.equal((await driver.prepareRevision(active, context)).ready, true);
  assert.equal(get("HTTPRoute").metadata.uid, route.metadata.uid);
  // Recovery must not retain an exception for a replaced snapshot whose
  // effective hook would intercept an otherwise valid callback.
  snapshot.data["openclaw.json"] = JSON.stringify({
    ...rendered,
    hooks: { enabled: true, path: "/api" },
  });
  await assert.rejects(
    driver.activateRevision(active, context),
    /does not match the serving revision/,
  );
  assert.equal(get("HTTPRoute"), undefined);
  assert.equal(get("SecurityPolicy"), undefined);
  snapshot.data["openclaw.json"] = JSON.stringify(rendered);
  await driver.activateRevision(active, context);
  const restored = get("HTTPRoute");

  // A failed candidate cannot revoke the serving revision's policy.
  await assert.rejects(
    driver.prepareRevision(
      {
        ...active,
        id: "candidate",
        revision: 2,
        configuration: { ...configuration, hooks: { enabled: true, path: "/api" } },
      },
      context,
    ),
    /hooks.path/,
  );
  assert.equal(get("HTTPRoute").metadata.uid, restored.metadata.uid);
  assert.ok(get("SecurityPolicy"));

  driver.options.gatewayRouting = { ...gatewayRouting };
  await assert.rejects(driver.prepareRevision(active, context), /purpose channels/);
  assert.equal(get("HTTPRoute"), undefined);
  assert.equal(get("SecurityPolicy"), undefined);
  assert.ok(get("HTTPRoute", name));

  driver.options.gatewayRouting = { ...gatewayRouting, public: { domains } };
  await driver.activateRevision(active, context);
  assert.ok(get("HTTPRoute"));
});

test("Strands Box admission rejects malformed skills even without repository bindings", async () => {
  const { staged, fixture } = await stagedStockFixture();
  const { revision } = staged;
  assert.equal(revision.repositoryCredentials, undefined);
  assert.throws(
    () =>
      fixture.driver.admitRevision({
        ...revision,
        configuration: { ...revision.configuration, skills: [] },
      }),
    (error) => {
      assert.ok(error instanceof ConfigurationHarnessError);
      assert.ok(error instanceof RevisionGatewayConfigurationError);
      assert.equal(error.code, "INVALID_GATEWAY_CONFIGURATION");
      assert.equal(error.message, "Configuration setting skills must be an object.");
      return true;
    },
  );
});

test("managed Strands Box requires canonical skills.allowBundled in immutable Gateway ConfigMaps", async () => {
  const cases = [
    { name: "model-only", repository: false, publicationAllowed: false },
    {
      name: "model-only-with-user-skills",
      repository: false,
      publicationAllowed: false,
      userSkills: { entries: { custom: { enabled: true } } },
    },
    { name: "repository-with-rest-skill", repository: true, publicationAllowed: true },
    { name: "repository-git-only", repository: true, publicationAllowed: false },
    // Checks read alone, without Actions, issues or pull requests, still needs the REST skill.
    { name: "repository-checks-read", repository: true, publicationAllowed: false, checks: true },
    {
      name: "explicit-allow-bundled",
      repository: false,
      publicationAllowed: false,
      explicitAllowBundled: ["weather"],
    },
  ];
  const isInvalidGatewayConfigMap = (error) =>
    error instanceof OwnershipFailure &&
    /Refusing invalid immutable Kubernetes ConfigMap gateway-/.test(error.message);
  for (const scenario of cases) {
    // The first Compute pass writes the immutable Gateway document before
    // the Gateway is ready for enrollment or the Proxy can receive a binding.
    const { revision, deployment, sourceId, sandbox } = await stockDeploymentCandidate();
    const proxy = new StrandsBoxCredentialProxyDriver(sandbox);
    const fixture = providerEndpointFixture({
      ...stagedDriverSelection(sandbox, proxy, deployment.driver.configurationId),
      servicePrincipalCredentials: { mode: "disabled" },
    });
    // The real Box Driver checks for an existing Harness Deployment before
    // Compute grants its workspace node access to the Gateway.
    fixture.clients.objects = Object.assign(
      new KubernetesObjectApi(createConfiguration()),
      fixture.clients.objects,
    );
    const prepare = {
      harnessAuth: revision.harnessAuth,
      configureCredentialDeployment: async () =>
        assert.fail("An unready Gateway cannot receive credentials."),
    };
    if (scenario.explicitAllowBundled !== undefined) {
      revision.configuration = {
        ...revision.configuration,
        skills: { allowBundled: scenario.explicitAllowBundled },
      };
    } else if (scenario.userSkills !== undefined) {
      revision.configuration = {
        ...revision.configuration,
        skills: structuredClone(scenario.userSkills),
      };
    }
    if (scenario.repository) {
      fixture.driver.options.images = { ...fixtureRelease, requireImmutableDigest: true };
      const repoSourceId = "cs_22222222-2222-4222-8222-222222222222";
      const grants = [{ repository: "acme/app", access: "write" }];
      const prRequest = githubPullRequestCreationRequest("acme/app");
      const gitRequests = [
        {
          binary: ANY_EXECUTABLE,
          host: "github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "GET", path: "/acme/app.git/info/refs" },
        },
        {
          binary: ANY_EXECUTABLE,
          host: "github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "POST", path: "/acme/app.git/git-upload-pack" },
        },
        {
          binary: ANY_EXECUTABLE,
          host: "github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "POST", path: "/acme/app.git/git-receive-pack" },
        },
      ];
      const repositoryRequests = [
        ...gitRequests,
        ...(scenario.publicationAllowed ? [prRequest] : []),
        ...(scenario.checks
          ? githubCheckStatusReadRequests("repos", "acme/app", { checks: true, statuses: false })
          : []),
      ];
      revision.credentialSources = [
        {
          sourceId,
          sourceType: "static",
          tokenServiceInstanceId: revision.credentialSources[0].tokenServiceInstanceId,
        },
        {
          sourceId: repoSourceId,
          sourceType: "github-app-installation",
          tokenServiceInstanceId: revision.credentialSources[0].tokenServiceInstanceId,
        },
      ];
      revision.repositoryCredentials = {
        authorization: "credential_source",
        driver: { id: "repository", implementation: "github" },
        bindings: [
          {
            repositoryRef: "app",
            profile: "github-repository",
            backendId: "github-primary",
            grant: {
              providerInstanceId: "github",
              repositoryId: "42",
              grantId: "acme/app",
            },
          },
        ],
      };
      revision.sandboxPolicy = {
        ...revision.sandboxPolicy,
        repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants),
      };
      revision.credentialDeployment = {
        ...deployment,
        bindings: [
          ...deployment.bindings,
          {
            bindingRef: "repository",
            sourceRef: {
              kind: "credential_source",
              namespaceId: revision.namespaceId,
              id: repoSourceId,
            },
            consumer: { kind: "repository" },
            projection: { environment: "GITHUB_TOKEN" },
            injectionPolicy: {
              allowedRequests: repositoryRequests.map((request) => ({
                ...request,
                presentation: { header: "authorization" },
              })),
            },
          },
        ],
        networkAccessPolicy: {
          allowed: [...deployment.networkAccessPolicy.allowed, ...repositoryRequests],
        },
      };
    }
    // Use a fresh revision so the scenario writes its own immutable Gateway ConfigMap.
    revision.id = `rev-${scenario.name}`;
    revision.revision += 1;
    revision.compute = {
      ...revision.compute,
      admission: fixture.driver.admitRevision(revision),
      ...(scenario.repository
        ? { runtimeInputs: fixture.driver.snapshotRuntimeInputs(revision) }
        : {}),
    };
    const runPrepare = async () => {
      const result = await fixture.prepare(revision, prepare);
      assert.equal(result.ready, false);
    };
    await runPrepare();
    const documentKey = [...fixture.objects.keys()].find((key) =>
      key.endsWith(`:gateway-${digest(revision.agentId)}-rev-${digest(revision.id)}`),
    );
    assert.ok(documentKey, scenario.name);
    const current = structuredClone(fixture.objects.get(documentKey));
    const rendered = JSON.parse(current.data["openclaw.json"]);
    assert.deepEqual(
      rendered.skills?.allowBundled,
      scenario.explicitAllowBundled ?? [],
      scenario.name,
    );
    if (scenario.repository) {
      assert.equal(rendered.skills.entries.github.enabled, false, scenario.name);
      if (scenario.publicationAllowed || scenario.checks) {
        assert.deepEqual(
          rendered.skills.load.extraDirs,
          ["/home/node/.oce/skills/github-repository-rest"],
          scenario.name,
        );
      } else {
        assert.equal(
          rendered.skills.entries["github-repository-rest"].enabled,
          false,
          scenario.name,
        );
      }
    }

    // Re-preparing with the canonical immutable Gateway ConfigMap succeeds without rewriting it.
    const writesBeforeCanonical = fixture.writes.length;
    await runPrepare();
    assert.equal(
      fixture.writes.slice(writesBeforeCanonical).some(({ kind }) => kind === "ConfigMap"),
      false,
      `${scenario.name}: canonical immutable gateway document is never rewritten`,
    );

    // Missing allowBundled (including pre-default documents) fails explicitly with OwnershipFailure.
    const missingAllowBundled = structuredClone(rendered);
    if (scenario.repository || scenario.userSkills !== undefined) {
      delete missingAllowBundled.skills.allowBundled;
    } else {
      delete missingAllowBundled.skills;
    }
    fixture.objects.set(documentKey, {
      ...structuredClone(current),
      data: { ...current.data, "openclaw.json": JSON.stringify(missingAllowBundled) },
    });
    const writesBeforeMissing = fixture.writes.length;
    await assert.rejects(fixture.prepare(revision, prepare), isInvalidGatewayConfigMap);
    assert.equal(
      fixture.writes.slice(writesBeforeMissing).some(({ kind }) => kind === "ConfigMap"),
      false,
      `${scenario.name}: an invalid immutable gateway document is never rewritten`,
    );

    // Altered allowBundled or another field fails explicitly with OwnershipFailure.
    const alteredBundled = structuredClone(rendered);
    alteredBundled.skills = { ...alteredBundled.skills, allowBundled: ["github"] };
    fixture.objects.set(documentKey, {
      ...structuredClone(current),
      data: { ...current.data, "openclaw.json": JSON.stringify(alteredBundled) },
    });
    await assert.rejects(fixture.prepare(revision, prepare), isInvalidGatewayConfigMap);

    const alteredBind = structuredClone(rendered);
    alteredBind.gateway = { ...alteredBind.gateway, bind: "loopback" };
    fixture.objects.set(documentKey, {
      ...structuredClone(current),
      data: { ...current.data, "openclaw.json": JSON.stringify(alteredBind) },
    });
    await assert.rejects(fixture.prepare(revision, prepare), isInvalidGatewayConfigMap);
  }
});
