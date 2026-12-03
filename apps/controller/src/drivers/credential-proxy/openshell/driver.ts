import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  numberedRequestPath,
  revisionCredentialSourceSnapshot,
} from "@openclaw-enterprise/contracts";
import type {
  Backend,
  AgentRevision,
  CredentialDeploymentConfiguration,
  CredentialDeploymentContext,
  CredentialProxyDriver,
  CredentialDeploymentReadiness,
  CredentialProjection,
  CredentialProxyRouting,
  CredentialSourceReference,
  CredentialUpdateNotification,
  DeploymentCredentialBinding,
  DeploymentPolicy,
  Namespace,
  ResolvedCredential,
  SandboxDriver,
} from "@openclaw-enterprise/contracts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
  CredentialWithdrawalRefusedError,
  DependencyUnavailableError,
  SandboxGatewayUnauthorizedError,
  SandboxNetworkPolicyConflictError,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { failureAfterCleanup } from "../../compute/cleanup-failure.ts";
import type { OpenShellSandboxDriver } from "../../sandbox/openshell/driver.ts";
import { OpenShellSandboxConfigurationFailure } from "../../sandbox/openshell/errors.ts";
import { GITHUB_ACTIONS_DOWNLOAD_HOSTS } from "../../repo/github/access/registry.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellBindingProviderName,
  openShellCredentialPathsOverlap,
  openShellNetworksOverlappingCredentialPath,
  openShellProjectedCredentialProviderName,
  type OpenShellCredentialRoute,
} from "../../sandbox/openshell/credential-policy.ts";
import {
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "../../sandbox/openshell/policy.ts";
import {
  narrowOpenShellRepositoryRoutes,
  openShellRepositoryRule,
  openShellRepositoryDeploymentPolicy,
} from "./repository-policy.ts";
import {
  openShellWorkspaceName,
  type OpenShellGateway,
} from "../../../backends/openshell/backend.ts";
import type {
  OpenShellGatewayClient,
  OpenShellPolicyStatus,
  OpenShellSandboxResponse,
} from "../../../backends/openshell/gateway-client.ts";
import type { OpenShellNativeProvider } from "../../token-service/openshell/driver.ts";
import {
  confirmSandboxAbsent,
  gatewayIdentityRefusal,
  OpenShellAdmissionLimitError,
  statusCode,
} from "../../../backends/openshell/gateway-errors.ts";
import {
  assertOpenShellDeploymentConfiguration,
  assertOpenShellDeploymentContext,
  assertOpenShellDeploymentRef,
  assertOpenShellPushedBindingScope,
  assertOpenShellPushedTarget,
  OpenShellCredentialDeliveryRefusedError,
  openShellDeliveryProviderNames,
  openShellEffectivePolicyMatches,
  openShellPushedPolicyMatches,
  prepareOccTokenServiceProviderCopy,
  readOwnedOpenShellPushedProvider,
  readOpenShellPushedProvider,
  retireOccTokenServiceProviderCopy,
  updateOccTokenServiceProviderCopy,
} from "./pushed-provider.ts";

type SourceVersionResolver = (
  sourceRef: CredentialSourceReference,
  signal: AbortSignal,
) => Promise<string>;

/** Attach the Provider for a credential binding to the paired OpenShell Sandbox. */
export class OpenShellCredentialProxyDriver implements CredentialProxyDriver {
  readonly capability = "credential_proxy_delivery" as const;
  readonly id: string;
  readonly implementation: string;
  private readonly backend: Backend<OpenShellGateway>;
  readonly nativeSourceOwner: boolean;
  private readonly sandbox: SandboxDriver &
    Pick<OpenShellSandboxDriver, "gitRuntimeProviderName" | "withdrawStagedCredentialRoute">;
  private sourceNamespaceResolver?: (
    sourceRef: CredentialSourceReference,
    signal: AbortSignal,
  ) => Promise<Readonly<Namespace>>;
  private sourceVersionResolver?: SourceVersionResolver;
  private sourceRevisionResolver?: (
    sourceRef: CredentialSourceReference,
    agentId: string,
    revisionId: string,
    signal: AbortSignal,
  ) => Promise<{
    readonly revision: Readonly<AgentRevision>;
    readonly activeBindingRefs: ReadonlySet<string>;
  }>;
  private nativeSourceResolver?: (
    sourceRef: CredentialSourceReference,
    signal: AbortSignal,
    purpose: "delivery" | "withdrawal",
  ) => Promise<OpenShellNativeProvider>;

  constructor(selection: {
    readonly id: string;
    readonly implementation: string;
    readonly tokenServiceImplementation: string;
    readonly backend: Backend<OpenShellGateway>;
    readonly sandbox: SandboxDriver &
      Pick<OpenShellSandboxDriver, "gitRuntimeProviderName" | "withdrawStagedCredentialRoute">;
  }) {
    this.nativeSourceOwner = selection.tokenServiceImplementation === "openshell/token-service";
    if (!this.nativeSourceOwner && selection.tokenServiceImplementation !== "occ/token-service") {
      throw new Error(
        "OpenShell credential delivery requires a supported TokenService implementation.",
      );
    }
    if (
      !selection.id ||
      selection.id !== selection.sandbox.id ||
      selection.implementation !== "openshell" ||
      selection.sandbox.implementation !== selection.implementation ||
      selection.sandbox.harnessResource === undefined
    ) {
      throw new Error("Native credential delivery requires the selected OpenShell Sandbox.");
    }
    this.id = selection.id;
    this.implementation = selection.implementation;
    this.backend = selection.backend;
    this.sandbox = selection.sandbox;
  }

  /** Retire delivery copies for an OCC-owned Source. */
  async retireSource(
    namespace: Readonly<Namespace>,
    source: CredentialSourceReference,
    signal: AbortSignal,
  ): Promise<void> {
    if (source.namespaceId !== namespace.id) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    if (this.nativeSourceOwner) {
      return;
    }
    const workspace = openShellWorkspaceName(namespace);
    const client = this.backend.client.clientForNamespace(namespace.name);
    if ((await client.getWorkspace(workspace, signal)) === undefined) {
      return;
    }
    const [providers, profiles] = await Promise.all([
      client.listProviders(workspace, signal),
      client.listProviderProfiles(workspace, signal),
    ]);
    for (const name of openShellDeliveryProviderNames(source, providers, profiles)) {
      await retireOccTokenServiceProviderCopy({ client, workspace, source, name, signal });
    }
  }

  /** Bind server-owned Source placement after platform state and Compute are available. */
  bindSourceNamespaceResolver(
    resolve: (
      sourceRef: CredentialSourceReference,
      signal: AbortSignal,
    ) => Promise<Readonly<Namespace>>,
  ): void {
    this.sourceNamespaceResolver ??= resolve;
  }

  bindSourceVersionResolver(resolve: SourceVersionResolver): void {
    this.sourceVersionResolver ??= resolve;
  }

  /** The Proxy needs the admitted Agent policy to recheck recipients before pushing updates. */
  bindSourceRevisionResolver(
    resolve: (
      sourceRef: CredentialSourceReference,
      agentId: string,
      revisionId: string,
      signal: AbortSignal,
    ) => Promise<{
      readonly revision: Readonly<AgentRevision>;
      readonly activeBindingRefs: ReadonlySet<string>;
    }>,
  ): void {
    this.sourceRevisionResolver = resolve;
  }

  bindNativeSourceResolver(
    resolve: NonNullable<OpenShellCredentialProxyDriver["nativeSourceResolver"]>,
  ): void {
    if (!this.nativeSourceOwner) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    this.nativeSourceResolver = resolve;
  }

  private async readNativeSource(
    sourceRef: CredentialSourceReference,
    signal: AbortSignal,
    purpose: "delivery" | "withdrawal" = "delivery",
  ) {
    if (!this.nativeSourceResolver) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    return this.nativeSourceResolver(sourceRef, signal, purpose);
  }

  private providerName(binding: DeploymentCredentialBinding): string {
    return openShellBindingProviderName(binding, this.nativeSourceOwner);
  }

  private async readDeploymentProvider(
    context: CredentialDeploymentContext,
    target: { client: OpenShellGatewayClient; workspace: string },
    binding: DeploymentCredentialBinding,
    purpose: "delivery" | "withdrawal" = "delivery",
  ) {
    if (!this.nativeSourceOwner) {
      return readOpenShellPushedProvider({
        client: target.client,
        workspace: target.workspace,
        namespaceId: context.namespace.id,
        binding,
        signal: context.signal,
      });
    }
    const provider = await this.readNativeSource(binding.sourceRef, context.signal, purpose);
    if (provider.workspace !== target.workspace || provider.name !== this.providerName(binding)) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    return provider;
  }

  async notifyCredentialUpdated(
    notification: CredentialUpdateNotification,
    resolveCredential: () => Promise<ResolvedCredential>,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const sourceRef = notification.sourceRef;
    if (sourceRef.kind !== "credential_source" || !sourceRef.id || !sourceRef.namespaceId) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    if (this.nativeSourceOwner) {
      const provider = await this.readNativeSource(sourceRef, signal);
      if (
        notification.version !== undefined &&
        (!positiveRevision(notification.version) ||
          BigInt(provider.resourceVersion) < BigInt(notification.version))
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      // OpenShell propagates updates to its own attached Providers.
      return;
    }
    if (!this.sourceNamespaceResolver) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const namespace = await this.sourceNamespaceResolver(sourceRef, signal);
    if (namespace.id !== sourceRef.namespaceId || namespace.status !== "ready") {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const workspace = openShellWorkspaceName(namespace);
    const client = this.backend.client.clientForNamespace(namespace.name);
    const names = openShellDeliveryProviderNames(
      sourceRef,
      await client.listProviders(workspace, signal),
    );
    // A repair rewrites every copy, even at the same version. Pin only the version so each
    // Provider still resolves fresh material after reading its own resource version.
    let repairVersion: string | undefined;
    const resolveForRepair = async () => {
      const resolved = await resolveCredential();
      repairVersion ??= resolved.version;
      if (resolved.version !== repairVersion) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      return resolved;
    };
    // Observe each update before the next changes the Sandbox's Provider environment revision.
    for (const name of names) {
      await this.pushCredentialUpdate({
        namespace,
        client,
        workspace,
        sourceRef,
        name,
        ...(notification.version === undefined ? {} : { version: notification.version }),
        resolveCredential:
          notification.version === undefined ? resolveForRepair : resolveCredential,
        signal,
      });
    }
  }

  private async pushCredentialUpdate(
    input: Parameters<typeof updateOccTokenServiceProviderCopy>[0] & {
      readonly client: OpenShellGatewayClient;
      readonly namespace: Readonly<Namespace>;
    },
  ): Promise<void> {
    const { client, workspace, signal } = input;
    if (!this.sourceRevisionResolver) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const repositoryProvider =
      input.name === openShellProjectedCredentialProviderName(input.sourceRef.id, "GITHUB_TOKEN");
    const listRecipients = async () => {
      if (!client.listSandboxes) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const sandboxes = await client.listSandboxes(workspace, signal);
      const ids = new Set<string>();
      const recipients: { sandbox: OpenShellSandboxResponse; sandboxId: string }[] = [];
      for (const sandbox of sandboxes) {
        const sandboxId = sandbox.id;
        const providers = sandbox.spec?.providers ?? [];
        if (
          !sandboxId ||
          ids.has(sandboxId) ||
          sandbox.workspace !== workspace ||
          !sandbox.spec ||
          !Array.isArray(providers) ||
          !providers.every((name) => typeof name === "string" && name.length > 0)
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        ids.add(sandboxId);
        if (providers.includes(input.name)) {
          recipients.push({ sandbox, sandboxId });
        }
      }
      return recipients;
    };
    const listAuthorizedRecipients = async () => {
      const recipients = await listRecipients();
      for (const { sandbox } of recipients) {
        if (sandbox.configurationActivated !== false) {
          await this.authorizedDeliveryTarget(
            input.namespace,
            input.sourceRef,
            input.name,
            sandbox,
            signal,
          );
        }
      }
      return recipients;
    };
    await listAuthorizedRecipients();
    const result = await updateOccTokenServiceProviderCopy(input, async () => {
      await listAuthorizedRecipients();
    });
    if (!result) {
      return;
    }
    const { provider, update } = result;
    const targets: { sandboxId: string; sandboxName: string; receiptId?: string }[] = [];
    if (update) {
      if (!update.mutationId || !Array.isArray(update.targetReceipts)) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      for (const receipt of update.targetReceipts) {
        const target = asRecord(receipt.desired);
        if (
          receipt.kind !== "PROVIDER_MUTATION_KIND_UPDATE" ||
          receipt.mutation_id !== update.mutationId ||
          receipt.provider !== provider.name ||
          receipt.workspace !== workspace ||
          typeof receipt.receipt_id !== "string" ||
          !receipt.receipt_id ||
          typeof target?.sandbox_id !== "string" ||
          !target.sandbox_id ||
          typeof target.sandbox !== "string" ||
          !target.sandbox ||
          target.provider_id !== provider.id ||
          String(target.provider_resource_version) !== provider.resourceVersion
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        targets.push({
          sandboxId: target.sandbox_id,
          sandboxName: target.sandbox,
          receiptId: receipt.receipt_id,
        });
      }
    } else {
      // A Sandbox can attach during credential resolution without changing the Provider version.
      const recipients = await listAuthorizedRecipients();
      for (const { sandbox, sandboxId } of recipients) {
        targets.push({ sandboxId, sandboxName: sandbox.name });
      }
    }
    const expectedKind = update
      ? "PROVIDER_MUTATION_KIND_UPDATE"
      : "PROVIDER_MUTATION_KIND_OBSERVE";
    for (const { sandboxId, sandboxName, receiptId: mutationReceiptId } of targets) {
      const readTarget = async () => {
        const sandbox = await client.getSandbox({ workspace, name: sandboxName }, signal);
        if (
          !sandbox ||
          sandbox.id !== sandboxId ||
          sandbox.name !== sandboxName ||
          sandbox.workspace !== workspace ||
          !Array.isArray(sandbox.spec?.providers) ||
          !sandbox.spec.providers.includes(provider.name)
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        return sandbox;
      };
      let sandbox = await readTarget();
      if (sandbox.configurationActivated === false) {
        continue;
      }
      let receiptId = mutationReceiptId;
      const readStatus = () =>
        client.getSandboxProviderStatus(workspace, sandboxName, provider.name, signal, receiptId);
      let status = await readStatus();
      if (!receiptId) {
        receiptId = status.receipt?.receiptId;
        if (!receiptId || status.receipt?.kind !== expectedKind) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
      }
      while (
        status.state === "PROVIDER_READINESS_STATE_PENDING" ||
        status.state === "PROVIDER_READINESS_STATE_PERSISTED"
      ) {
        await delay(250, undefined, { signal });
        status = await readStatus();
      }
      sandbox = await readTarget();
      const desired = status.receipt?.desired;
      const observed = status.observed;
      const admission = sandbox.configurationAdmission;
      if (
        status.state !== "PROVIDER_READINESS_STATE_READY" ||
        (status.reason !== undefined &&
          status.reason !== "PROVIDER_READINESS_REASON_UNSPECIFIED") ||
        status.receipt?.kind !== expectedKind ||
        status.receipt.workspace !== workspace ||
        status.receipt.provider !== provider.name ||
        status.receipt.receiptId !== receiptId ||
        status.completedOperationId !== receiptId ||
        !desired ||
        desired.sandboxId !== sandbox.id ||
        desired.sandbox !== sandbox.name ||
        desired.providerId !== provider.id ||
        desired.providerResourceVersion !== provider.resourceVersion ||
        !desired.attachmentEpoch ||
        desired.attachmentEpoch !== sandbox.spec?.provider_attachment_epoch ||
        !positiveRevision(desired.providerEnvRevision) ||
        !positiveRevision(desired.configRevision) ||
        !/^[0-9a-f]{64}$/.test(desired.policyHash) ||
        admission?.state !== 2 ||
        admission.provider_env_revision !== desired.providerEnvRevision ||
        admission.config_revision !== desired.configRevision ||
        admission.policy_hash !== desired.policyHash ||
        !observed?.sessionId ||
        !positiveRevision(observed.sequence) ||
        (observed.reason !== "" && observed.reason !== "PROVIDER_READINESS_REASON_UNSPECIFIED") ||
        observed.attachmentEpoch !== desired.attachmentEpoch ||
        observed.providerEnvRevision !== desired.providerEnvRevision ||
        observed.configRevision !== desired.configRevision ||
        observed.policyHash !== desired.policyHash ||
        !observed.credentialsInstalled ||
        !observed.policyActive ||
        !observed.launchEnvironmentInstalled ||
        !observed.processInstanceId ||
        !status.networkInstanceId ||
        status.networkInstanceId !== sandbox.mainProcessInstanceId ||
        !validObservationTimes(status.observedTime, status.evaluatedTime)
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      if (repositoryProvider) {
        if (!client.getSandboxConfig || !client.getSandboxPolicyStatus) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        const { context, routes } = await this.authorizedDeliveryTarget(
          input.namespace,
          input.sourceRef,
          input.name,
          sandbox,
          signal,
        );
        const expected = this.repositoryPolicies(context, sandbox, routes).combined;
        const [config, policyStatus] = await Promise.all([
          client.getSandboxConfig(workspace, sandboxName, signal),
          client.getSandboxPolicyStatus(workspace, sandboxName, signal),
        ]);
        const revision = asRecord(policyStatus.revision);
        if (
          revision?.status !== "POLICY_STATUS_LOADED" ||
          policyStatus.active_version !== revision.version ||
          config.version !== revision.version ||
          config.policy_hash !== desired.policyHash ||
          config.configuration_admitted !== true ||
          config.configuration_error ||
          !sameOpenShellPolicy(revision.policy, expected) ||
          !openShellPushedPolicyMatches(revision.policy, config.policy, routes) ||
          !this.repositoryEffectivePolicyMatches(
            revision.policy,
            config.policy,
            context,
            sandbox,
            routes,
          )
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
      } else if (!update) {
        // A recipient staged at the last inventory can be serving by the time we observe READY.
        await this.authorizedDeliveryTarget(
          input.namespace,
          input.sourceRef,
          input.name,
          sandbox,
          signal,
        );
      }
    }
    if (!update) {
      const current = await client.getProvider(workspace, provider.name, signal);
      if (current?.id !== provider.id || current.resourceVersion !== provider.resourceVersion) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
    }
  }

  private async authorizedDeliveryTarget(
    namespace: Readonly<Namespace>,
    sourceRef: CredentialSourceReference,
    providerName: string,
    sandbox: OpenShellSandboxResponse,
    signal: AbortSignal,
  ) {
    const agentId = sandbox.annotations["openclaw.dev/agent-id"];
    const revisionId = sandbox.annotations["openclaw.dev/revision-id"];
    if (!this.sourceRevisionResolver || !agentId || !revisionId) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const { revision, activeBindingRefs } = await this.sourceRevisionResolver(
      sourceRef,
      agentId,
      revisionId,
      signal,
    );
    const context = { namespace, revision, signal };
    const deployment = revision.credentialDeployment;
    if (
      revision.namespaceId !== sourceRef.namespaceId ||
      revision.agentId !== agentId ||
      revision.id !== revisionId ||
      this.sandbox.harnessResource?.(context)?.resourceName !== sandbox.name ||
      !deployment ||
      !deployment.bindings.some(
        (binding) =>
          activeBindingRefs.has(binding.bindingRef) &&
          isDeepStrictEqual(binding.sourceRef, sourceRef) &&
          this.providerName(binding) === providerName,
      )
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const routes = this.routes(deployment, revision).filter(({ binding }) =>
      activeBindingRefs.has(binding.bindingRef),
    );
    return { context, routes };
  }

  async deployProxy(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["deployProxy"]>[1],
  ): Promise<{ readonly proxyRouting?: CredentialProxyRouting }> {
    assertOpenShellDeploymentContext(context, this.sandbox.id);
    assertOpenShellDeploymentRef(context, input.deployment);
    const admitted = context.revision.credentialDeployment;
    if (!admitted) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    this.routes(
      {
        ...admitted,
        networkAccessPolicy: input.networkAccessPolicy,
        injectionPolicies: input.injectionPolicies,
      },
      context.revision,
    );
    return {};
  }

  async configureDeployment(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["configureDeployment"]>[1],
  ): Promise<{ readonly credentialProjections: readonly CredentialProjection[] }> {
    assertOpenShellDeploymentContext(context, this.sandbox.id);
    assertOpenShellDeploymentConfiguration(context, input);
    const admitted = context.revision.credentialDeployment;
    if (!admitted) {
      throw new DependencyUnavailableError("The native credential bindings are unavailable.");
    }
    const sourceVersion = this.sourceVersionResolver;
    if (!this.nativeSourceOwner && !sourceVersion) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const routes = this.routes(admitted, context.revision);
    if (!isDeepStrictEqual(input.injectionPolicies, admitted.injectionPolicies)) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const remaining = new Map(admitted.bindings.map((binding) => [binding.bindingRef, binding]));
    for (const supplied of input.bindings) {
      const { binding } = supplied;
      if (
        !isDeepStrictEqual(binding, remaining.get(binding.bindingRef)) ||
        supplied.sharedProviderRef !== undefined ||
        typeof supplied.resolveCredential !== "function"
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      remaining.delete(binding.bindingRef);
      assertOpenShellPushedBindingScope(context, binding);
    }
    const initialTarget = await this.readSandboxTarget(context, input);
    const attached = initialTarget.sandbox.spec?.providers;
    if (
      !initialTarget.sandbox.spec ||
      (attached !== undefined && !Array.isArray(attached)) ||
      [...remaining.values()].some(
        (binding) =>
          binding.consumer.kind === "model" || attached?.includes(this.providerName(binding)),
      )
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    if (typeof initialTarget.client.attachSandboxProviderWithReceipt !== "function") {
      throw new DependencyUnavailableError("Native credential attachment is unavailable.");
    }
    const selected = new Set(input.bindings.map(({ binding }) => binding.bindingRef));
    const selectedRoutes = routes.filter(({ binding }) => selected.has(binding.bindingRef));
    const repositoryPolicy = selectedRoutes.some(
      ({ binding }) => binding.consumer.kind === "repository",
    )
      ? await this.repositoryPolicyBeforeDelivery(context, input, initialTarget, selectedRoutes)
      : undefined;
    // An unguarded caller can reconcile an already-complete delivery by readback only.
    const reuseOnly =
      input.bindings.some(({ binding }) => binding.consumer.kind === "repository") &&
      typeof context.withRepositoryRelease !== "function";
    const prepared: DeploymentCredentialBinding[] = [];
    try {
      for (const supplied of input.bindings) {
        const { binding } = supplied;
        const deliveryProvider = this.nativeSourceOwner
          ? await this.readDeploymentProvider(context, initialTarget, binding)
          : await prepareOccTokenServiceProviderCopy({
              client: initialTarget.client,
              reuseOnly,
              withRepositoryRelease:
                binding.consumer.kind === "repository" ? context.withRepositoryRelease : undefined,
              workspace: initialTarget.workspace,
              namespaceId: context.namespace.id,
              binding,
              requireCurrentVersion:
                revisionCredentialSourceSnapshot(context.revision, binding.sourceRef.id)
                  ?.sourceType === "oauth2-refresh-token",
              // Rotation can finish while the first Provider is absent from the Gateway.
              // Read custody after the copy is visible, independent of the Worker's material cache.
              verifySourceVersion: async (provider) => {
                const version = await sourceVersion!(binding.sourceRef, context.signal);
                if (version !== provider.sourceVersion) {
                  // Source delivery can refresh this copy conditionally. Deleting by name here
                  // could remove a newer Provider that won the race.
                  throw new ActivationPendingError(
                    "CREDENTIAL_ACTIVATION_PENDING",
                    "The OpenShell Provider is waiting for the current credential.",
                  );
                }
              },
              resolveCredential: async () => {
                const target = await this.readSandboxTarget(context, input);
                if (repositoryPolicy) {
                  await this.repositoryPolicyBeforeDelivery(context, input, target, selectedRoutes);
                }
                return supplied.resolveCredential();
              },
              signal: context.signal,
            });
        if (!this.nativeSourceOwner && !reuseOnly) {
          prepared.push(binding);
        }
        const target = await this.readSandboxTarget(context, input);
        const providers = target.sandbox.spec?.providers;
        if (!target.sandbox.spec || (providers !== undefined && !Array.isArray(providers))) {
          throw new DependencyUnavailableError("The native Sandbox has no Provider membership.");
        }
        if (!providers?.includes(deliveryProvider.name)) {
          if (reuseOnly) {
            throw new OpenShellCredentialDeliveryRefusedError();
          }
          if (typeof target.client.attachSandboxProviderWithReceipt !== "function") {
            throw new DependencyUnavailableError("Native credential attachment is unavailable.");
          }
          // TODO(CP2): accepted race: a same-name replacement can reuse this version. Remove when
          // Gateway atomically enforces the expected Sandbox ID: https://github.com/NVIDIA/OpenShell/issues/5794
          const attach = () =>
            target.client.attachSandboxProviderWithReceipt!(
              target.workspace,
              target.name,
              deliveryProvider.name,
              context.signal,
              { expectedResourceVersion: target.sandbox.resourceVersion, requestId: randomUUID() },
            );
          const attached = await (binding.consumer.kind === "repository" &&
          context.withRepositoryRelease
            ? context.withRepositoryRelease(attach)
            : attach());
          if (
            !attached ||
            attached.providerId !== deliveryProvider.id ||
            attached.providerResourceVersion !== deliveryProvider.resourceVersion
          ) {
            throw new DependencyUnavailableError(
              "The native Provider attachment receipt is unavailable.",
            );
          }
          assertOpenShellPushedTarget(attached.sandbox, target.workspace, target.name, input);
          if (
            !Array.isArray(attached.sandbox.spec?.providers) ||
            !attached.sandbox.spec.providers.includes(deliveryProvider.name)
          ) {
            throw new DependencyUnavailableError("The native Provider attachment is unavailable.");
          }
        }
        const current = await this.readDeploymentProvider(context, target, binding);
        if (!isDeepStrictEqual(current, deliveryProvider)) {
          throw new DependencyUnavailableError(
            "The native credential Provider changed during attachment.",
          );
        }
        const after = await this.readSandboxTarget(context, input);
        if (
          !Array.isArray(after.sandbox.spec?.providers) ||
          !after.sandbox.spec.providers.includes(deliveryProvider.name)
        ) {
          throw new DependencyUnavailableError("The native Provider attachment changed.");
        }
      }
      const configured = await this.readSandboxTarget(context, input);
      const providers = configured.sandbox.spec?.providers;
      if (
        !Array.isArray(providers) ||
        admitted.bindings.some((binding) => {
          const selected = !remaining.has(binding.bindingRef);
          return providers.includes(this.providerName(binding)) !== selected;
        })
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      if (repositoryPolicy) {
        const target = await this.readSandboxTarget(context, input);
        const status = await target.client.getPolicyStatus!(
          { workspace: target.workspace, sandbox: target.name },
          context.signal,
        );
        requireLoadedRepositoryPolicy(status, repositoryPolicy);
        if (!sameOpenShellPolicy(status.policy, repositoryPolicy.combined)) {
          if (reuseOnly) {
            throw new OpenShellCredentialDeliveryRefusedError();
          }
          if (!target.sandbox.resourceVersion || !target.client.updatePolicy) {
            throw new DependencyUnavailableError(
              "The combined credential policy cannot be applied.",
            );
          }
          const publish = () =>
            target.client.updatePolicy!(
              {
                workspace: target.workspace,
                sandbox: target.name,
                policy: repositoryPolicy.combined,
                expectedResourceVersion: target.sandbox.resourceVersion,
                requestId: randomUUID(),
              },
              context.signal,
            );
          await (context.withRepositoryRelease
            ? context.withRepositoryRelease(publish)
            : publish());
        }
      }
      return {
        credentialProjections: input.bindings.map(({ binding }) => ({
          bindingRef: binding.bindingRef,
          environment: binding.projection.environment,
          placeholder: { kind: "runtime" as const },
        })),
      };
    } catch (attachmentError) {
      if (
        attachmentError instanceof ActivationPendingError &&
        attachmentError.code === "CREDENTIAL_ACTIVATION_PENDING"
      ) {
        throw attachmentError;
      }
      throw await failureAfterCleanup(
        attachmentError,
        "Native credential attachment failed and Provider cleanup is unconfirmed.",
        prepared.map(
          (binding) => () =>
            retireOccTokenServiceProviderCopy({
              client: initialTarget.client,
              workspace: initialTarget.workspace,
              source: binding.sourceRef,
              name: this.providerName(binding),
              signal: context.signal,
              retainIfAttached: true,
            }),
        ),
      );
    }
  }

  async getDeploymentStatus(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ): Promise<CredentialDeploymentReadiness> {
    try {
      assertOpenShellDeploymentContext(context, this.sandbox.id);
      assertOpenShellDeploymentConfiguration(context, expected);
      const admitted = context.revision.credentialDeployment;
      if (!admitted || admitted.proxyDriverId !== this.id) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const admittedRoutes = this.routes(admitted, context.revision);
      const target = await this.readSandboxTarget(context, expected);
      const attached = target.sandbox.spec?.providers;
      if (!Array.isArray(attached)) {
        return { state: "pending" };
      }
      const bindings = admitted.bindings.filter((binding) =>
        attached.includes(this.providerName(binding)),
      );
      const active = new Set(bindings.map(({ bindingRef }) => bindingRef));
      if (
        bindings.length === 0 ||
        admitted.bindings.some(
          ({ bindingRef, consumer }) => consumer.kind === "model" && !active.has(bindingRef),
        )
      ) {
        return { state: "pending" };
      }
      const routes = admittedRoutes.filter((route) => active.has(route.binding.bindingRef));
      const providers = [];
      for (const binding of bindings) {
        assertOpenShellPushedBindingScope(context, binding);
        const provider = await this.readDeploymentProvider(context, target, binding);
        providers.push({ binding, provider });
      }
      if (!target.client.getSandboxConfig || !target.client.getSandboxPolicyStatus) {
        return { state: "pending" };
      }
      const [config, policyStatus] = await Promise.all([
        target.client.getSandboxConfig(target.workspace, target.name, context.signal),
        target.client.getSandboxPolicyStatus(target.workspace, target.name, context.signal),
      ]);
      const revision = asRecord(policyStatus.revision);
      if (
        revision?.status === "POLICY_STATUS_FAILED" ||
        revision?.status === "POLICY_STATUS_SUPERSEDED" ||
        config.configuration_error
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      if (
        revision?.status !== "POLICY_STATUS_LOADED" ||
        policyStatus.active_version !== revision.version ||
        config.configuration_admitted !== true
      ) {
        return { state: "pending" };
      }
      const admission = target.sandbox.configurationAdmission;
      if (!admission) {
        return { state: "pending" };
      }
      if (
        admission.state !== 2 ||
        admission.error ||
        !admission.instance_id ||
        config.workspace !== target.workspace ||
        config.policy_source !== 1 ||
        config.global_policy_version ||
        config.policy_validation_failure_mode !== "fail_closed" ||
        config.configuration_instance_id !== admission.instance_id ||
        !Number.isSafeInteger(config.version) ||
        Number(config.version) < 1 ||
        config.version !== revision.version ||
        admission.policy_version !== config.version ||
        !/^[0-9a-f]{64}$/.test(String(config.policy_hash)) ||
        admission.policy_hash !== config.policy_hash ||
        !positiveRevision(config.config_revision) ||
        admission.config_revision !== config.config_revision ||
        !positiveRevision(config.provider_env_revision) ||
        !positiveRevision(admission.provider_env_revision) ||
        !config.provider_attachment_epoch ||
        config.provider_attachment_epoch !== target.sandbox.spec?.provider_attachment_epoch ||
        !/^[0-9a-f]{64}$/.test(String(revision.policy_hash)) ||
        !openShellPushedPolicyMatches(revision.policy, config.policy, routes) ||
        (routes.some(({ binding }) => binding.consumer.kind === "repository") &&
          (!sameOpenShellPolicy(
            revision.policy,
            this.repositoryPolicies(context, target.sandbox, routes).combined,
          ) ||
            !this.repositoryEffectivePolicyMatches(
              revision.policy,
              config.policy,
              context,
              target.sandbox,
              routes,
            )))
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const effectiveNetworks = asRecord(asRecord(config.policy)?.network_policies);
      if (
        !effectiveNetworks ||
        withdrawnPathsOverlap(
          effectiveNetworks,
          admittedRoutes.filter((route) => !active.has(route.binding.bindingRef)),
          routes,
        )
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      if (admission.provider_env_revision !== config.provider_env_revision) {
        return { state: "pending" };
      }
      for (const { binding, provider } of providers) {
        // Provider-only status reconstruction records a Gateway-owned OBSERVE receipt. It does
        // not invoke an upstream user operation or claim a missed credential push completed.
        const status = await target.client.getSandboxProviderStatus(
          target.workspace,
          target.name,
          provider.name,
          context.signal,
        );
        if (
          status.state === "PROVIDER_READINESS_STATE_PENDING" ||
          status.state === "PROVIDER_READINESS_STATE_PERSISTED"
        ) {
          return { state: "pending" };
        }
        const desired = status.receipt?.desired;
        const observed = status.observed;
        const unspecified = "PROVIDER_READINESS_REASON_UNSPECIFIED";
        if (
          status.state !== "PROVIDER_READINESS_STATE_READY" ||
          (status.reason !== undefined && status.reason !== unspecified) ||
          status.receipt?.kind !== "PROVIDER_MUTATION_KIND_OBSERVE" ||
          !status.receipt.receiptId ||
          status.receipt.workspace !== target.workspace ||
          status.receipt.provider !== provider.name ||
          !desired ||
          desired.sandboxId !== expected.targetRef.sandboxId ||
          desired.sandbox !== target.name ||
          desired.providerId !== provider.id ||
          desired.providerResourceVersion !== provider.resourceVersion ||
          desired.attachmentEpoch !== config.provider_attachment_epoch ||
          desired.providerEnvRevision !== config.provider_env_revision ||
          desired.configRevision !== config.config_revision ||
          desired.policyHash !== config.policy_hash ||
          !observed ||
          !observed.sessionId ||
          !positiveRevision(observed.sequence) ||
          (observed.reason !== "" && observed.reason !== unspecified) ||
          observed.attachmentEpoch !== desired.attachmentEpoch ||
          observed.providerEnvRevision !== desired.providerEnvRevision ||
          observed.configRevision !== desired.configRevision ||
          observed.policyHash !== desired.policyHash ||
          !observed.credentialsInstalled ||
          !observed.policyActive ||
          !observed.launchEnvironmentInstalled ||
          !observed.processInstanceId ||
          !status.networkInstanceId ||
          target.sandbox.mainProcessInstanceId !== status.networkInstanceId ||
          !validObservationTimes(status.observedTime, status.evaluatedTime)
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        const after = await this.readDeploymentProvider(context, target, binding);
        if (!isDeepStrictEqual(after, provider)) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
      }
      return { state: "ready" };
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof CredentialDeploymentFailedError) {
        return { state: "failed", code: error.code };
      }
      if (error instanceof OpenShellCredentialDeliveryRefusedError) {
        return { state: "failed", code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED" };
      }
      if (error instanceof ActivationPendingError || statusCode(error) === 5) {
        return { state: "pending" };
      }
      if (error instanceof OpenShellAdmissionLimitError) {
        throw error;
      }
      throw new DependencyUnavailableError(
        "The native credential deployment status is unavailable.",
      );
    }
  }

  async removeDeployment(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["removeDeployment"]>[1],
  ): Promise<void> {
    assertOpenShellDeploymentContext(context, this.sandbox.id);
    if ("unboundDeployment" in input) {
      assertOpenShellDeploymentRef(context, input.unboundDeployment);
      return;
    }
    const expected = {
      targetRef: input.targetRef,
      configurationId: context.revision.configurationId,
    };
    assertOpenShellDeploymentConfiguration(context, expected);
    try {
      const scope = this.sandboxScope(context);
      const admitted = context.revision.credentialDeployment;
      if (!admitted || admitted.proxyDriverId !== this.id) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const routes = this.routes(admitted, context.revision);
      const selected = new Set(
        input.bindingRefs ?? admitted.bindings.map(({ bindingRef }) => bindingRef),
      );
      const bindings = admitted.bindings.filter((binding) => selected.has(binding.bindingRef));
      if (bindings.length === 0 || bindings.length !== selected.size) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      for (const binding of bindings) {
        assertOpenShellPushedBindingScope(context, binding);
      }
      const readSandbox = () =>
        scope.client.getSandbox({ workspace: scope.workspace, name: scope.name }, context.signal);
      const refused = gatewayIdentityRefusal(
        scope.workspace,
        "credential withdrawal is unconfirmed",
      );
      const absent = () =>
        confirmSandboxAbsent(
          scope.client,
          scope.workspace,
          context.signal,
          refused,
          () => new OpenShellCredentialDeliveryRefusedError(),
          readSandbox,
        );
      const exactWithdrawal = input.bindingRefs !== undefined;
      const assertTarget = (target: Parameters<typeof assertOpenShellPushedTarget>[0]) => {
        try {
          assertOpenShellPushedTarget(target, scope.workspace, scope.name, expected);
        } catch (error) {
          if (exactWithdrawal && error instanceof OpenShellCredentialDeliveryRefusedError) {
            throw new CredentialWithdrawalRefusedError(
              "CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT",
              "The Sandbox does not match the withdrawn binding target.",
            );
          }
          throw error;
        }
      };
      if (!exactWithdrawal && this.sandbox.workspaceStorage === "provider") {
        const sandbox = (await refused(readSandbox)) ?? (await absent());
        if (sandbox) {
          assertOpenShellPushedTarget(sandbox, scope.workspace, scope.name, expected);
          await refused(() =>
            this.removeStoppedCredentialRoutes(
              context,
              expected,
              { ...scope, sandbox },
              new Set(bindings.map((binding) => this.providerName(binding))),
              routes,
            ),
          );
        }
      }
      for (const binding of bindings) {
        const providerName = this.providerName(binding);
        const sandbox = (await refused(readSandbox)) ?? (await absent());
        if (sandbox) {
          assertTarget(sandbox);
          const providers = sandbox.spec?.providers;
          if (!sandbox.spec || (providers !== undefined && !Array.isArray(providers))) {
            throw new OpenShellCredentialDeliveryRefusedError();
          }
          if (exactWithdrawal) {
            await refused(() =>
              routes.some(({ binding: candidate }) => candidate.consumer.kind === "repository")
                ? this.withdrawRepositoryDeploymentRoute(
                    context,
                    expected,
                    binding.bindingRef,
                    routes,
                  )
                : this.sandbox.withdrawStagedCredentialRoute(
                    context,
                    expected.targetRef.sandboxId,
                    binding.bindingRef,
                  ),
            );
          }
          if (providers?.includes(providerName) || exactWithdrawal) {
            if (providers?.includes(providerName)) {
              try {
                await refused(async () => {
                  if (this.nativeSourceOwner) {
                    await this.readDeploymentProvider(context, scope, binding, "withdrawal");
                  } else {
                    await readOwnedOpenShellPushedProvider({
                      client: scope.client,
                      workspace: scope.workspace,
                      binding,
                      signal: context.signal,
                    });
                  }
                });
              } catch (error) {
                if (exactWithdrawal && error instanceof OpenShellCredentialDeliveryRefusedError) {
                  throw new CredentialWithdrawalRefusedError(
                    "CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT",
                    "The Provider does not belong to the withdrawn Source.",
                  );
                }
                throw error;
              }
            }
            // TODO(CP2): accepted same-name replacement race until Gateway can enforce the immutable
            // Sandbox ID before detach: https://github.com/NVIDIA/OpenShell/issues/5794
            const detached = await refused(() =>
              scope.client.detachSandboxProvider(
                scope.workspace,
                scope.name,
                providerName,
                context.signal,
              ),
            );
            if (exactWithdrawal) {
              if (!detached?.receiptId) {
                throw new OpenShellCredentialDeliveryRefusedError();
              }
              const status = await refused(() =>
                scope.client.getSandboxProviderStatus(
                  scope.workspace,
                  scope.name,
                  providerName,
                  context.signal,
                  detached.receiptId,
                ),
              );
              if (
                status.state !== "PROVIDER_READINESS_STATE_REVOKED" ||
                status.receipt?.receiptId !== detached.receiptId ||
                status.receipt.kind !== "PROVIDER_MUTATION_KIND_DETACH" ||
                status.receipt.workspace !== scope.workspace ||
                status.receipt.provider !== providerName ||
                status.receipt.desired?.sandboxId !== expected.targetRef.sandboxId ||
                status.receipt.desired.sandbox !== scope.name
              ) {
                throw new DependencyUnavailableError(
                  "The native credential detach receipt is not revoked.",
                );
              }
            }
            const after = (await refused(readSandbox)) ?? (await absent());
            if (after) {
              assertTarget(after);
              const remaining = after.spec?.providers;
              if (
                !after.spec ||
                (remaining !== undefined && !Array.isArray(remaining)) ||
                remaining?.includes(providerName)
              ) {
                throw new OpenShellCredentialDeliveryRefusedError();
              }
            }
          }
        }
        if (!this.nativeSourceOwner) {
          await refused(() =>
            retireOccTokenServiceProviderCopy({
              client: scope.client,
              workspace: scope.workspace,
              source: binding.sourceRef,
              name: providerName,
              signal: context.signal,
              retainIfAttached: true,
            }),
          );
        }
      }
    } catch (error) {
      context.signal.throwIfAborted();
      if (
        error instanceof CredentialWithdrawalRefusedError ||
        error instanceof OpenShellCredentialDeliveryRefusedError ||
        error instanceof OpenShellAdmissionLimitError ||
        error instanceof SandboxGatewayUnauthorizedError
      ) {
        throw error;
      }
      if (
        error instanceof OpenShellSandboxConfigurationFailure ||
        error instanceof SandboxNetworkPolicyConflictError
      ) {
        throw new CredentialWithdrawalRefusedError(
          "CREDENTIAL_WITHDRAWAL_MISCONFIGURED",
          error.message,
        );
      }
      throw new DependencyUnavailableError("The native credential withdrawal is unconfirmed.");
    }
  }

  private routes(policy: DeploymentPolicy, revision: CredentialDeploymentContext["revision"]) {
    try {
      return narrowOpenShellRepositoryRoutes(
        revision,
        compileOpenShellCredentialPolicy(policy, undefined, this.nativeSourceOwner)
          .credentialRoutes,
      );
    } catch {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
  }

  private repositoryEffectivePolicyMatches(
    source: unknown,
    effective: unknown,
    context: CredentialDeploymentContext,
    sandbox: OpenShellSandboxResponse,
    routes: readonly OpenShellCredentialRoute[],
  ): boolean {
    const attached = sandbox.spec?.providers ?? [];
    if (!Array.isArray(attached)) {
      return false;
    }
    const approved = [
      this.sandbox.gitRuntimeProviderName(context.revision),
      ...routes.map(({ provider }) => provider),
    ];
    return openShellEffectivePolicyMatches(
      source,
      effective,
      approved.filter((name) => attached.includes(name)),
    );
  }

  private repositoryPolicies(
    context: CredentialDeploymentContext,
    sandbox: Parameters<typeof assertOpenShellPushedTarget>[0],
    routes: readonly OpenShellCredentialRoute[],
  ) {
    const baseline = asRecord(sandbox?.spec?.policy);
    if (
      !baseline ||
      context.revision.sandboxPolicy?.driverId !== this.id ||
      context.revision.sandboxPolicy.implementation !== this.implementation
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    try {
      return openShellRepositoryDeploymentPolicy(
        context.revision,
        baseline,
        routes,
        this.nativeSourceOwner,
      );
    } catch {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
  }

  private async repositoryPolicyBeforeDelivery(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
    target: Awaited<ReturnType<OpenShellCredentialProxyDriver["readSandboxTarget"]>>,
    routes: readonly OpenShellCredentialRoute[],
  ) {
    const policies = this.repositoryPolicies(context, target.sandbox, routes);
    if (!target.client.getPolicyStatus || !target.client.updatePolicy) {
      throw new DependencyUnavailableError("The combined credential policy is unavailable.");
    }
    const status = await target.client.getPolicyStatus(
      { workspace: target.workspace, sandbox: target.name },
      context.signal,
    );
    requireLoadedRepositoryPolicy(status, policies);
    await this.readSandboxTarget(context, expected);
    return policies;
  }

  private async removeStoppedCredentialRoutes(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
    target: Awaited<ReturnType<OpenShellCredentialProxyDriver["readSandboxTarget"]>>,
    providers: ReadonlySet<string>,
    routes: readonly OpenShellCredentialRoute[],
  ): Promise<void> {
    const { client, workspace, name, sandbox } = target;
    const stopped = (value: OpenShellSandboxResponse) =>
      value.phase === "SANDBOX_PHASE_STOPPED" || value.phase === 7;
    if (!stopped(sandbox) || !client.getPolicyStatus || !client.updatePolicy) {
      throw new DependencyUnavailableError("The stopped Sandbox policy cannot be reduced.");
    }
    const request = { workspace, sandbox: name };
    const { policy } = await client.getPolicyStatus(request, context.signal);
    const networks = asRecord(policy.network_policies) ?? {};
    const remaining = { ...networks };
    // Signed downloads have no Provider. Retire their exact admitted group with the Repository.
    if (
      context.revision.credentialDeployment?.networkAccessPolicy.allowed.some(({ host }) =>
        GITHUB_ACTIONS_DOWNLOAD_HOSTS.includes(host.toLowerCase()),
      ) &&
      routes.some(
        (route) => route.binding.consumer.kind === "repository" && providers.has(route.provider),
      )
    ) {
      const { combined, repositoryPublicRuleNames } = this.repositoryPolicies(
        context,
        sandbox,
        routes,
      );
      const admitted = asRecord(combined.network_policies);
      for (const name of repositoryPublicRuleNames) {
        if (
          !admitted ||
          (Object.hasOwn(networks, name) && !sameOpenShellPolicy(networks[name], admitted[name]))
        ) {
          throw new SandboxNetworkPolicyConflictError(
            "The stored Repository download rule differs from the revision.",
          );
        }
        delete remaining[name];
        const endpoints = asRecord(admitted[name])?.endpoints;
        if (
          !Array.isArray(endpoints) ||
          endpoints.some((entry) => {
            const host = asRecord(entry)?.host;
            return (
              typeof host !== "string" ||
              openShellNetworkRouteMayOverlap(remaining, { host, port: 443 })
            );
          })
        ) {
          throw new SandboxNetworkPolicyConflictError(
            "Another stored rule overlaps the withdrawn Repository download route.",
          );
        }
      }
    }
    for (const [name, value] of Object.entries(remaining)) {
      const rule = asRecord(value);
      if (!rule || !Array.isArray(rule.endpoints)) {
        continue;
      }
      const endpoints = rule.endpoints.filter((value) => {
        const provider = asRecord(asRecord(value)?.credential_binding)?.provider;
        return typeof provider !== "string" || !providers.has(provider);
      });
      if (endpoints.length === 0 && rule.endpoints.length > 0) {
        delete remaining[name];
      } else if (endpoints.length !== rule.endpoints.length) {
        remaining[name] = { ...rule, endpoints };
      }
    }
    const reduced = { ...policy, network_policies: remaining };
    if (sameOpenShellPolicy(policy, reduced)) {
      return;
    }
    // OpenShell validates detach against the stored policy, even with no supervisor running.
    await client.updatePolicy(
      {
        ...request,
        policy: reduced,
        expectedResourceVersion: sandbox.resourceVersion,
        requestId: randomUUID(),
      },
      context.signal,
    );
    const observed = await client.getPolicyStatus(request, context.signal);
    const { sandbox: after } = await this.readSandboxTarget(context, expected);
    if (!stopped(after) || !sameOpenShellPolicy(observed.policy, reduced)) {
      throw new DependencyUnavailableError("The stopped Sandbox policy reduction is unconfirmed.");
    }
  }

  private async withdrawRepositoryDeploymentRoute(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
    bindingRef: string,
    routes: readonly OpenShellCredentialRoute[],
  ): Promise<void> {
    const target = await this.readSandboxTarget(context, expected);
    const client = target.client;
    if (!client.getPolicyStatus || !client.updatePolicy || !client.getSandboxConfig) {
      throw new DependencyUnavailableError("The combined credential policy cannot be reduced.");
    }
    const { combined: admitted, repositoryPublicRuleNames } = this.repositoryPolicies(
      context,
      target.sandbox,
      routes,
    );
    const admittedNetworks = asRecord(admitted.network_policies);
    const request = { workspace: target.workspace, sandbox: target.name };
    const current = await client.getPolicyStatus(request, context.signal);
    const currentNetworks = asRecord(asRecord(current.policy)?.network_policies);
    if (
      !admittedNetworks ||
      !currentNetworks ||
      current.state !== "POLICY_STATUS_LOADED" ||
      current.activeVersion !== current.version
    ) {
      throw new DependencyUnavailableError("The current combined credential policy is not loaded.");
    }
    const owned = new Map<string, OpenShellCredentialRoute>();
    for (const [name, value] of Object.entries(admittedNetworks)) {
      const rule = asRecord(value);
      const endpoints = rule?.endpoints;
      if (!Array.isArray(endpoints) || endpoints.length !== 1) {
        continue;
      }
      const endpoint = asRecord(endpoints[0]);
      const route = routes.find(
        (candidate) =>
          candidate.provider === asRecord(endpoint?.credential_binding)?.provider &&
          candidate.endpointPath === endpoint?.path &&
          candidate.host === endpoint?.host &&
          sameOpenShellPolicy(rule?.binaries, [{ path: candidate.binary }]) &&
          sameOpenShellPolicy(endpoint?.ports, [candidate.port]),
      );
      if (route) {
        owned.set(name, route);
      }
    }
    const withdrawingRepository = routes.some(
      ({ binding }) => binding.bindingRef === bindingRef && binding.consumer.kind === "repository",
    );
    const retainingRepository =
      !withdrawingRepository &&
      [...owned].some(
        ([name, route]) =>
          route.binding.consumer.kind === "repository" && Object.hasOwn(currentNetworks, name),
      );
    if (
      owned.size !== routes.length ||
      !routes.some(({ binding }) => binding.bindingRef === bindingRef) ||
      Object.keys(admittedNetworks).some(
        (name) =>
          !Object.hasOwn(currentNetworks, name) &&
          !owned.has(name) &&
          (retainingRepository || !repositoryPublicRuleNames.has(name)),
      ) ||
      !sameOpenShellPolicy(current.policy, {
        ...admitted,
        network_policies: Object.fromEntries(
          Object.entries(admittedNetworks).filter(([name]) => Object.hasOwn(currentNetworks, name)),
        ),
      })
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "The current policy differs from the admitted credential routes.",
      );
    }
    const reduced = {
      ...admitted,
      network_policies: Object.fromEntries(
        Object.entries(currentNetworks).filter(
          ([name]) =>
            owned.get(name)?.binding.bindingRef !== bindingRef &&
            !(withdrawingRepository && repositoryPublicRuleNames.has(name)),
        ),
      ),
    };
    const retained = [...owned.entries()]
      .filter(([name]) => Object.hasOwn(reduced.network_policies, name))
      .map(([, route]) => route);
    const selected = routes.filter(({ binding }) => binding.bindingRef === bindingRef);
    const overlaps = (networks: Record<string, unknown>) =>
      withdrawnPathsOverlap(networks, selected, retained) ||
      (withdrawingRepository &&
        [...repositoryPublicRuleNames].some((name) => Object.hasOwn(networks, name)));
    if (overlaps(reduced.network_policies)) {
      throw new SandboxNetworkPolicyConflictError(
        "The reduced policy still permits the withdrawn credential path.",
      );
    }
    if (!sameOpenShellPolicy(current.policy, reduced)) {
      if (!target.sandbox.resourceVersion) {
        throw new DependencyUnavailableError("The Sandbox resource version is unavailable.");
      }
      await client.updatePolicy(
        {
          ...request,
          policy: reduced,
          expectedResourceVersion: target.sandbox.resourceVersion,
          requestId: randomUUID(),
        },
        context.signal,
      );
    }
    const observed = await client.getPolicyStatus(request, context.signal);
    const effective = await client.getSandboxConfig(target.workspace, target.name, context.signal);
    const effectiveNetworks = asRecord(asRecord(effective.policy)?.network_policies);
    if (observed.state !== "POLICY_STATUS_LOADED" || observed.activeVersion !== observed.version) {
      throw new DependencyUnavailableError(
        "The effective reduced credential policy is unconfirmed.",
      );
    }
    if (!sameOpenShellPolicy(observed.policy, reduced)) {
      if (observed.version === current.version && !sameOpenShellPolicy(current.policy, reduced)) {
        throw new DependencyUnavailableError("The reduced credential policy is still loading.");
      }
      throw new SandboxNetworkPolicyConflictError("The loaded credential policy was not reduced.");
    }
    if (effective.version !== observed.version || effective.configuration_admitted !== true) {
      throw new DependencyUnavailableError(
        "The reduced credential configuration is still loading.",
      );
    }
    if (
      effective.configuration_error ||
      effective.workspace !== target.workspace ||
      !effectiveNetworks ||
      !this.repositoryEffectivePolicyMatches(
        observed.policy,
        effective.policy,
        context,
        target.sandbox,
        routes,
      ) ||
      (retained.length > 0 &&
        !openShellPushedPolicyMatches(observed.policy, effective.policy, retained)) ||
      overlaps(effectiveNetworks)
    ) {
      throw new SandboxNetworkPolicyConflictError(
        "The effective reduced policy is unsafe or retained credential delivery is not ready.",
      );
    }
  }

  private sandboxScope(context: CredentialDeploymentContext) {
    const ref = this.sandbox.harnessResource!({
      namespace: context.namespace,
      revision: context.revision,
    });
    if (ref.agentId !== context.revision.agentId || ref.revisionId !== context.revision.id) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const client = this.backend.client.clientForNamespace(ref.namespaceName);
    const workspace = openShellWorkspaceName(context.namespace);
    return { client, workspace, name: ref.resourceName };
  }

  private async readSandboxTarget(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
  ) {
    assertOpenShellDeploymentConfiguration(context, expected);
    const scope = this.sandboxScope(context);
    const sandbox = await scope.client.getSandbox(
      { workspace: scope.workspace, name: scope.name },
      context.signal,
    );
    assertOpenShellPushedTarget(sandbox, scope.workspace, scope.name, expected);
    return { ...scope, sandbox };
  }
}

function requireLoadedRepositoryPolicy(
  status: OpenShellPolicyStatus,
  policies: ReturnType<typeof openShellRepositoryDeploymentPolicy>,
): void {
  if (
    ![policies.idle, policies.generic, policies.combined].some((policy) =>
      sameOpenShellPolicy(status.policy, policy),
    )
  ) {
    throw new OpenShellCredentialDeliveryRefusedError();
  }
  if (
    status.state === "POLICY_STATUS_PENDING" ||
    (status.state === "POLICY_STATUS_LOADED" && status.activeVersion < status.version)
  ) {
    throw new ActivationPendingError(
      "CREDENTIAL_ACTIVATION_PENDING",
      "OpenShell is loading the admitted Repository policy.",
    );
  }
  if (status.state !== "POLICY_STATUS_LOADED" || status.activeVersion !== status.version) {
    throw new OpenShellCredentialDeliveryRefusedError();
  }
}

function positiveRevision(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d*$/.test(value);
}

function validObservationTimes(
  observed: string | undefined,
  evaluated: string | undefined,
): boolean {
  const observedAt = Date.parse(observed ?? "");
  const evaluatedAt = Date.parse(evaluated ?? "");
  return Number.isFinite(observedAt) && Number.isFinite(evaluatedAt) && observedAt <= evaluatedAt;
}

// The renderer alone can identify the numbered path behind a native glob.
// Ignore a disjoint glob only after matching the entire retained rule.
function withdrawnPathsOverlap(
  networks: Record<string, unknown>,
  selected: readonly OpenShellCredentialRoute[],
  retained: readonly OpenShellCredentialRoute[],
) {
  const numbered = retained.flatMap((route) => {
    if (route.binding.consumer.kind !== "repository" || !numberedRequestPath(route.path)) {
      return [];
    }
    const rule = openShellRepositoryRule(route);
    const actual = networks[rule.name];
    if (
      !Object.hasOwn(networks, rule.name) ||
      !openShellEffectivePolicyMatches(
        { network_policies: { [rule.name]: rule } },
        { network_policies: { [rule.name]: actual } },
        [],
      )
    ) {
      return [];
    }
    return [{ name: rule.name, path: route.path }];
  });
  return selected.some((route) =>
    openShellNetworkRouteMayOverlap(
      openShellNetworksOverlappingCredentialPath(networks, route.path),
      route,
      numbered
        .filter((known) => !openShellCredentialPathsOverlap(known.path, route.path))
        .map(({ name }) => name),
    ),
  );
}
