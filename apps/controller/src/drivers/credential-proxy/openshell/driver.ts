import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  revisionCredentialSourceSnapshot,
  usesSharedTokenLifecycle,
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
  type RepositoryTokenCopyRef,
} from "@openclaw-enterprise/occ";
import { asRecord } from "@openclaw-enterprise/utils";
import { failureAfterCleanup } from "../../compute/cleanup-failure.ts";
import { reduceStagedCredentialPolicy } from "../../sandbox/openshell/staged-credential-policy.ts";
import type { OpenShellSandboxDriver } from "../../sandbox/openshell/driver.ts";
import { OpenShellSandboxConfigurationFailure } from "../../sandbox/openshell/errors.ts";
import { assertPublicGitReads } from "../../sandbox/openshell/git-network-policy.ts";
import {
  compileOpenShellCredentialPolicy,
  openShellBindingProviderName,
  openShellNetworksOverlappingCredentialPath,
  openShellRepositoryTokenProviderName,
  openShellProjectedCredentialProviderName,
  type OpenShellCredentialRoute,
} from "../../sandbox/openshell/credential-policy.ts";
import {
  hasAdmittedFailClosedSandboxConfig,
  matchesManagedPolicyBaseline,
  openShellNetworkRouteMayOverlap,
  sameOpenShellPolicy,
} from "../../sandbox/openshell/policy.ts";
import {
  narrowOpenShellRepositoryRoutes,
  openShellRepositoryDeploymentPolicy,
} from "./repository-policy.ts";
import {
  openShellWorkspaceName,
  type OpenShellGateway,
} from "../../../backends/openshell/backend.ts";
import { openShellWithdrawalRequest } from "../../../backends/openshell/gateway-client.ts";
import type {
  OpenShellGatewayClient,
  OpenShellPolicyStatus,
  OpenShellProviderDesiredIdentity,
  OpenShellSandboxProviderStatus,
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

interface RepositoryTokenCopyOperations {
  canWrite(ref: RepositoryTokenCopyRef): Promise<boolean>;
  begin(ref: RepositoryTokenCopyRef, version: string, signal: AbortSignal): Promise<boolean>;
  settle(ref: RepositoryTokenCopyRef, version: string, provider?: string): Promise<boolean>;
  confirm(ref: RepositoryTokenCopyRef, version: string): Promise<void>;
  retire(ref: RepositoryTokenCopyRef): Promise<void>;
}

type SourceVersionResolver = (
  sourceRef: CredentialSourceReference,
  signal: AbortSignal,
) => Promise<string>;

// OpenShell encodes ConfigurationAdmissionState as an integer in Sandbox status.
const ADMISSION_PENDING = 1;
const ADMISSION_ACCEPTED = 2;

/** Attach the Provider for a credential binding to the paired OpenShell Sandbox. */
export class OpenShellCredentialProxyDriver implements CredentialProxyDriver {
  readonly capability = "credential_proxy" as const;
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
  private repositoryTokenCopies?: RepositoryTokenCopyOperations;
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

  canAttachNativeSources(
    sandbox: SandboxDriver | undefined,
    backend: Backend<OpenShellGateway>,
  ): boolean {
    return this.nativeSourceOwner && this.sandbox === sandbox && this.backend === backend;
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

  bindRepositoryTokenCopies(operations: RepositoryTokenCopyOperations): void {
    this.repositoryTokenCopies ??= operations;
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

  private providerName(
    binding: DeploymentCredentialBinding,
    revision: Readonly<AgentRevision>,
  ): string {
    return openShellBindingProviderName(binding, this.nativeSourceOwner, revision);
  }

  private repositoryTokenCopy(
    context: CredentialDeploymentContext,
    binding: DeploymentCredentialBinding,
  ): RepositoryTokenCopyRef | undefined {
    return binding.consumer.kind === "repository" &&
      revisionCredentialSourceSnapshot(context.revision, binding.sourceRef.id)?.sourceType ===
        "static"
      ? {
          namespaceId: context.namespace.id,
          credentialSourceId: binding.sourceRef.id,
          agentId: context.revision.agentId,
          revisionId: context.revision.id,
        }
      : undefined;
  }

  private async pushRepositoryToken(
    context: CredentialDeploymentContext,
    binding: DeploymentCredentialBinding,
    target: Awaited<ReturnType<OpenShellCredentialProxyDriver["readSandboxTarget"]>>,
    expected: CredentialDeploymentConfiguration,
    resolveCredential: () => Promise<ResolvedCredential>,
    routes: readonly OpenShellCredentialRoute[],
    attach: boolean,
  ) {
    const ref = this.repositoryTokenCopy(context, binding);
    const copies = this.repositoryTokenCopies;
    const sourceVersion = this.sourceVersionResolver;
    const dispatch = context.dispatchStagedWrite;
    if (!ref || !copies || !sourceVersion || !dispatch || !(await copies.canWrite(ref))) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const name = this.providerName(binding, context.revision);
    const providerInput = {
      client: target.client,
      workspace: target.workspace,
      namespaceId: context.namespace.id,
      binding,
      providerName: name,
      signal: context.signal,
    };
    const current = attach
      ? await prepareOccTokenServiceProviderCopy({
          ...providerInput,
          requireCurrentVersion: false,
          // A late Create can establish only an inert Provider. A token requires a
          // conditional update of an existing Provider after the database fence commits.
          resolveCredential: async () => ({
            credential: "oce-unprivileged-bootstrap-sentinel",
            version: "initial",
          }),
        })
      : await readOpenShellPushedProvider(providerInput);
    if (
      current.loanExpiresAt &&
      Date.parse(current.loanExpiresAt) - Date.now() > 7.5 * 60_000 &&
      current.sourceVersion === (await sourceVersion(binding.sourceRef, context.signal))
    ) {
      return current;
    }
    const checkTarget = async () => {
      const live = await this.readSandboxTarget(context, expected);
      const providers = live.sandbox.spec?.providers;
      const attached = Array.isArray(providers) && providers.includes(name);
      if (!attach && !attached) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      await this.repositoryPolicyBeforeDelivery(context, expected, live, routes);
    };
    let writeVersion: string | undefined;
    let sent = false;
    let refusedByGateway = false;
    try {
      const result = await updateOccTokenServiceProviderCopy(
        {
          client: target.client,
          workspace: target.workspace,
          sourceRef: binding.sourceRef,
          name,
          resolveCredential,
          signal: context.signal,
          repositoryWrite: async (version, send) => {
            if (!(await copies.begin(ref, version, context.signal))) {
              throw new OpenShellCredentialDeliveryRefusedError();
            }
            writeVersion = version;
            return dispatch(() => {
              context.signal.throwIfAborted();
              sent = true;
              return send().catch((error: unknown) => {
                // Only the reply to the write can prove the write was refused.
                refusedByGateway = statusCode(error) === 5 || statusCode(error) === 10;
                throw error;
              });
            });
          },
        },
        checkTarget,
      );
      if (!result?.update || !writeVersion) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      context.signal.throwIfAborted();
      await checkTarget();
      await dispatch(async () => {});
      if (!(await copies.settle(ref, writeVersion, name))) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      return result.provider;
    } catch (error) {
      if (writeVersion && (!sent || refusedByGateway)) {
        await copies.settle(ref, writeVersion);
      }
      throw error;
    }
  }

  async renewRepositoryToken(
    context: CredentialDeploymentContext,
    binding: DeploymentCredentialBinding,
    activeBindings: readonly DeploymentCredentialBinding[],
    resolveCredential: () => Promise<ResolvedCredential>,
  ): Promise<void> {
    const scope = this.sandboxScope(context);
    const sandbox = await scope.client.getSandbox(
      { workspace: scope.workspace, name: scope.name },
      context.signal,
    );
    if (!sandbox?.id) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const expected: CredentialDeploymentConfiguration = {
      targetRef: {
        namespaceId: context.namespace.id,
        agentId: context.revision.agentId,
        revisionId: context.revision.id,
        sandboxId: sandbox.id,
      },
      configurationId: context.revision.configurationId,
    };
    const target = await this.readSandboxTarget(context, expected);
    const policy = context.revision.credentialDeployment;
    if (!policy) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const active = new Set(activeBindings.map(({ bindingRef }) => bindingRef));
    const routes = this.routes(policy, context.revision).filter(({ binding }) =>
      active.has(binding.bindingRef),
    );
    await this.pushRepositoryToken(
      context,
      binding,
      target,
      expected,
      resolveCredential,
      routes,
      false,
    );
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
        providerName: this.providerName(binding, context.revision),
        signal: context.signal,
      });
    }
    const provider = await this.readNativeSource(binding.sourceRef, context.signal, purpose);
    if (
      provider.workspace !== target.workspace ||
      provider.name !== this.providerName(binding, context.revision)
    ) {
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
    const beforeWrite = new Map<string, OpenShellSandboxResponse>();
    const result = await updateOccTokenServiceProviderCopy(input, async () => {
      for (const { sandbox, sandboxId } of await listAuthorizedRecipients()) {
        beforeWrite.set(sandboxId, sandbox);
      }
    });
    if (!result) {
      return;
    }
    const { provider, update } = result;
    const targets: {
      sandboxId: string;
      sandboxName: string;
      receiptId?: string;
      providerEnvRevision?: unknown;
    }[] = [];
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
          providerEnvRevision: target.provider_env_revision,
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
    for (const target of targets) {
      const { sandboxId, sandboxName } = target;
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
      if ((await readTarget()).configurationActivated === false) {
        continue;
      }
      let receiptId = target.receiptId;
      const readStatus = () =>
        client.getSandboxProviderStatus(workspace, sandboxName, provider.name, signal, receiptId);
      const initial = await readStatus();
      if (!receiptId) {
        receiptId = initial.receipt?.receiptId;
        if (!receiptId || initial.receipt?.kind !== expectedKind) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
      }
      const confirmDelivery = async (status: OpenShellSandboxProviderStatus) => {
        if (
          status.state === "PROVIDER_READINESS_STATE_PENDING" ||
          status.state === "PROVIDER_READINESS_STATE_PERSISTED"
        ) {
          return;
        }
        const sandbox = await readTarget();
        const admission = sandbox.configurationAdmission;
        if (admission?.state !== ADMISSION_ACCEPTED) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        const desired = assertProviderStatusReady(status, {
          kind: expectedKind,
          workspace,
          sandboxId: sandbox.id,
          sandboxName: sandbox.name,
          provider,
          receiptId,
          attachmentEpoch: sandbox.spec?.provider_attachment_epoch,
          providerEnvRevision: target.providerEnvRevision ?? admission.provider_env_revision,
          configRevision: admission.config_revision,
          policyHash: admission.policy_hash,
          mainProcessInstanceId: sandbox.mainProcessInstanceId,
        });
        if (admission.provider_env_revision === desired.providerEnvRevision) {
          return { sandbox, desired };
        }
        // OpenShell publishes supervisor readiness separately from Sandbox admission.
        // Only the unchanged pre-write admission can still be catching up to this UPDATE.
        const previous = beforeWrite.get(sandboxId);
        if (
          previous?.name !== sandboxName ||
          previous.mainProcessInstanceId !== sandbox.mainProcessInstanceId ||
          previous.spec?.provider_attachment_epoch !== desired.attachmentEpoch ||
          admission.error ||
          !positiveRevision(admission.provider_env_revision) ||
          !isDeepStrictEqual(previous.configurationAdmission, admission)
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
      };
      let confirmed = await confirmDelivery(initial);
      while (!confirmed) {
        await delay(250, undefined, { signal });
        confirmed = await confirmDelivery(await readStatus());
      }
      const { sandbox, desired } = confirmed;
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
          !sameOpenShellPolicy(
            revision.policy,
            this.repositoryPolicies(context, sandbox, revision.policy, routes).combined,
          ) ||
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
          this.providerName(binding, context.revision) === providerName,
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
  ): Promise<{ readonly proxyRouting?: CredentialProxyRouting }> {
    assertOpenShellDeploymentContext(context, this.sandbox.id);
    const admitted = context.revision.credentialDeployment;
    if (admitted?.proxyDriverId !== this.id) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    this.routes(admitted, context.revision);
    return {};
  }

  async configureDeployment(
    context: CredentialDeploymentContext,
    input: Parameters<CredentialProxyDriver["configureDeployment"]>[1],
  ): Promise<{ readonly credentialProjections: readonly CredentialProjection[] }> {
    assertOpenShellDeploymentContext(context, this.sandbox.id);
    assertOpenShellDeploymentConfiguration(context, input);
    const admitted = context.revision.credentialDeployment;
    if (admitted?.proxyDriverId !== this.id) {
      throw new DependencyUnavailableError("The native credential bindings are unavailable.");
    }
    const sourceVersion = this.sourceVersionResolver;
    if (!this.nativeSourceOwner && !sourceVersion) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const routes = this.routes(admitted, context.revision);
    const remaining = new Map(admitted.bindings.map((binding) => [binding.bindingRef, binding]));
    const selected = input.bindings.map(({ bindingRef, resolveCredential }) => {
      const binding = remaining.get(bindingRef);
      if (!binding || typeof resolveCredential !== "function") {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      remaining.delete(bindingRef);
      assertOpenShellPushedBindingScope(context, binding);
      return { binding, resolveCredential };
    });
    const initialTarget = await this.readSandboxTarget(context, input);
    const attached = initialTarget.sandbox.spec?.providers;
    if (
      !initialTarget.sandbox.spec ||
      (attached !== undefined && !Array.isArray(attached)) ||
      [...remaining.values()].some(
        (binding) =>
          binding.consumer.kind === "model" ||
          attached?.includes(this.providerName(binding, context.revision)),
      )
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    if (typeof initialTarget.client.attachSandboxProviderWithReceipt !== "function") {
      throw new DependencyUnavailableError("Native credential attachment is unavailable.");
    }
    const selectedRoutes = routes.filter(({ binding }) => !remaining.has(binding.bindingRef));
    const repositoryPolicy = selectedRoutes.some(
      ({ binding }) => binding.consumer.kind === "repository",
    )
      ? await this.repositoryPolicyBeforeDelivery(context, input, initialTarget, selectedRoutes)
      : undefined;
    const prepared: DeploymentCredentialBinding[] = [];
    try {
      for (const { binding, resolveCredential } of selected) {
        const deliveryProvider = this.repositoryTokenCopy(context, binding)
          ? await this.pushRepositoryToken(
              context,
              binding,
              initialTarget,
              input,
              resolveCredential,
              selectedRoutes,
              true,
            )
          : this.nativeSourceOwner
            ? await this.readDeploymentProvider(context, initialTarget, binding)
            : await prepareOccTokenServiceProviderCopy({
                client: initialTarget.client,
                workspace: initialTarget.workspace,
                namespaceId: context.namespace.id,
                binding,
                providerName: this.providerName(binding, context.revision),
                requireCurrentVersion: usesSharedTokenLifecycle(
                  revisionCredentialSourceSnapshot(context.revision, binding.sourceRef.id)
                    ?.sourceType,
                ),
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
                    await this.repositoryPolicyBeforeDelivery(
                      context,
                      input,
                      target,
                      selectedRoutes,
                    );
                  }
                  return resolveCredential();
                },
                signal: context.signal,
              });
        if (!this.nativeSourceOwner) {
          prepared.push(binding);
        }
        const target = await this.readSandboxTarget(context, input);
        const providers = target.sandbox.spec?.providers;
        if (!target.sandbox.spec || (providers !== undefined && !Array.isArray(providers))) {
          throw new DependencyUnavailableError("The native Sandbox has no Provider membership.");
        }
        if (!providers?.includes(deliveryProvider.name)) {
          if (typeof target.client.attachSandboxProviderWithReceipt !== "function") {
            throw new DependencyUnavailableError("Native credential attachment is unavailable.");
          }
          // TODO(CP2): accepted race: a same-name replacement can reuse this version. Remove when
          // Gateway atomically enforces the expected Sandbox ID: https://github.com/NVIDIA/OpenShell/issues/5794
          const attached = await target.client.attachSandboxProviderWithReceipt(
            target.workspace,
            target.name,
            deliveryProvider.name,
            context.signal,
            { expectedResourceVersion: target.sandbox.resourceVersion, requestId: randomUUID() },
            context.dispatchStagedWrite,
          );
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
          return providers.includes(this.providerName(binding, context.revision)) !== selected;
        })
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      if (repositoryPolicy) {
        const target = await this.readSandboxTarget(context, input);
        this.requireRepositoryBaseline(target.sandbox, repositoryPolicy.idle);
        const status = await target.client.getPolicyStatus!(
          { workspace: target.workspace, sandbox: target.name },
          context.signal,
        );
        requireLoadedRepositoryPolicy(status, repositoryPolicy);
        if (!sameOpenShellPolicy(status.policy, repositoryPolicy.combined)) {
          if (!target.sandbox.resourceVersion || !target.client.updatePolicy) {
            throw new DependencyUnavailableError(
              "The combined credential policy cannot be applied.",
            );
          }
          await target.client.updatePolicy(
            {
              workspace: target.workspace,
              sandbox: target.name,
              policy: repositoryPolicy.combined,
              expectedResourceVersion: target.sandbox.resourceVersion,
              requestId: randomUUID(),
            },
            context.signal,
          );
        }
      }
      return {
        credentialProjections: selected.map(({ binding }) => ({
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
              name: this.providerName(binding, context.revision),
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
        attached.includes(this.providerName(binding, context.revision)),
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
      if (
        !hasAdmittedFailClosedSandboxConfig(config, target.workspace) ||
        !positivePolicyVersion(config.version) ||
        !positivePolicyVersion(revision.version) ||
        !/^[0-9a-f]{64}$/.test(String(config.policy_hash)) ||
        !/^[0-9a-f]{64}$/.test(String(revision.policy_hash)) ||
        !positiveRevision(config.config_revision) ||
        !positiveRevision(config.provider_env_revision) ||
        !config.provider_attachment_epoch ||
        config.provider_attachment_epoch !== target.sandbox.spec?.provider_attachment_epoch
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      // The parallel Gateway reads can straddle publication of a new policy.
      if (config.version !== revision.version) {
        return { state: "pending" };
      }
      if (!openShellPushedPolicyMatches(revision.policy, config.policy, routes)) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const effectiveNetworks = asRecord(asRecord(config.policy)?.network_policies);
      // A withdrawn Repository leaves its revision's public Git policy in force.
      // Check the whole policy even when only other Providers remain attached.
      if (admittedRoutes.some(({ binding }) => binding.consumer.kind === "repository")) {
        if (
          !sameOpenShellPolicy(
            revision.policy,
            this.repositoryPolicies(context, target.sandbox, revision.policy, routes).combined,
          ) ||
          !this.repositoryEffectivePolicyMatches(
            revision.policy,
            config.policy,
            context,
            target.sandbox,
            routes,
          )
        ) {
          throw new OpenShellCredentialDeliveryRefusedError();
        }
      } else {
        const defaults = context.revision.sandboxPolicy?.defaults;
        assertPublicGitReads(defaults, asRecord(asRecord(revision.policy)?.network_policies));
        assertPublicGitReads(defaults, effectiveNetworks);
      }
      if (
        !effectiveNetworks ||
        admittedRoutes.some(
          (route) =>
            !active.has(route.binding.bindingRef) &&
            openShellNetworkRouteMayOverlap(
              openShellNetworksOverlappingCredentialPath(effectiveNetworks, route),
              route,
            ),
        )
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }

      // The supervisor reports admission separately from policy loading.
      const admission = target.sandbox.configurationAdmission;
      if (!admission || (admission.state === ADMISSION_PENDING && !admission.error)) {
        return { state: "pending" };
      }
      if (
        admission.state !== ADMISSION_ACCEPTED ||
        admission.error ||
        !admission.instance_id ||
        config.configuration_instance_id !== admission.instance_id ||
        !positivePolicyVersion(admission.policy_version) ||
        admission.policy_version > config.version ||
        !positiveRevision(admission.config_revision) ||
        !positiveRevision(admission.provider_env_revision) ||
        !/^[0-9a-f]{64}$/.test(String(admission.policy_hash)) ||
        (admission.config_revision === config.config_revision &&
          admission.policy_hash !== config.policy_hash)
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      // Only policy versions are ordered. Both revisions are opaque fingerprints.
      if (
        admission.policy_version !== config.version ||
        admission.config_revision !== config.config_revision ||
        admission.provider_env_revision !== config.provider_env_revision
      ) {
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
        // StartSandbox retains the previous instance ID until the new supervisor connects.
        // If OBSERVE saw the replacement first, confirm it on the same owned Sandbox.
        const initialProcessId = target.sandbox.mainProcessInstanceId;
        const currentProcessId =
          status.state === "PROVIDER_READINESS_STATE_READY" &&
          status.networkInstanceId &&
          status.networkInstanceId !== initialProcessId
            ? (await this.readSandboxTarget(context, expected)).sandbox.mainProcessInstanceId
            : initialProcessId;
        let refusal: OpenShellCredentialDeliveryRefusedError | undefined;
        try {
          assertProviderStatusReady(status, {
            kind: "PROVIDER_MUTATION_KIND_OBSERVE",
            workspace: target.workspace,
            sandboxId: expected.targetRef.sandboxId,
            sandboxName: target.name,
            provider,
            attachmentEpoch: config.provider_attachment_epoch,
            providerEnvRevision: config.provider_env_revision,
            configRevision: config.config_revision,
            policyHash: config.policy_hash,
            mainProcessInstanceId: currentProcessId,
          });
        } catch (error) {
          if (!(error instanceof OpenShellCredentialDeliveryRefusedError)) {
            throw error;
          }
          refusal = error;
        }
        const after = await this.readDeploymentProvider(context, target, binding);
        if (refusal || !isDeepStrictEqual(after, provider)) {
          // A credential renewal updates the Provider in place and gives the Sandbox a new
          // Provider environment. If one landed after the reads above, check the new snapshot.
          // A replaced Provider, a mismatch with no such change, or a FAILED report for the
          // new snapshot stays a refusal.
          const latestConfig = await target.client.getSandboxConfig(
            target.workspace,
            target.name,
            context.signal,
          );
          if (
            after.id === provider.id &&
            (after.resourceVersion !== provider.resourceVersion ||
              latestConfig.provider_env_revision !== config.provider_env_revision) &&
            !providerStatusFailedOnSnapshot(status, after, latestConfig)
          ) {
            return { state: "pending" };
          }
          throw refusal ?? new OpenShellCredentialDeliveryRefusedError();
        }
        // Recheck the entire configuration against one process before release.
        if (currentProcessId !== initialProcessId) {
          return { state: "pending" };
        }
      }
      for (const { binding, provider } of providers) {
        const ref = this.repositoryTokenCopy(context, binding);
        if (ref) {
          if (!this.repositoryTokenCopies || !(await this.repositoryTokenCopies.canWrite(ref))) {
            throw new OpenShellCredentialDeliveryRefusedError();
          }
          if (!("sourceVersion" in provider) || typeof provider.sourceVersion !== "string") {
            throw new OpenShellCredentialDeliveryRefusedError();
          }
          await this.repositoryTokenCopies.confirm(ref, provider.sourceVersion);
        }
      }
      return { state: "ready" };
    } catch (error) {
      context.signal.throwIfAborted();
      if (error instanceof CredentialDeploymentFailedError) {
        return { state: "failed", code: error.code };
      }
      if (
        error instanceof OpenShellCredentialDeliveryRefusedError ||
        error instanceof SandboxNetworkPolicyConflictError
      ) {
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
      for (const binding of context.revision.credentialDeployment?.bindings ?? []) {
        if (this.repositoryTokenCopy(context, binding)) {
          await this.retireRepositoryToken(context, binding);
        }
      }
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
              new Set(bindings.map((binding) => this.providerName(binding, context.revision))),
              routes,
            ),
          );
        }
      }
      for (const binding of bindings) {
        const providerName = this.providerName(binding, context.revision);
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
                      providerName,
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
        if (this.repositoryTokenCopy(context, binding)) {
          await refused(() => this.retireRepositoryToken(context, binding));
        } else if (!this.nativeSourceOwner) {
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

  private async retireRepositoryToken(
    context: CredentialDeploymentContext,
    binding: DeploymentCredentialBinding,
  ): Promise<void> {
    const ref = this.repositoryTokenCopy(context, binding);
    if (!ref) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    await this.retireInactiveRepositoryToken(context.namespace, ref, context.signal);
  }

  async retireInactiveRepositoryToken(
    namespace: Readonly<Namespace>,
    ref: RepositoryTokenCopyRef,
    signal: AbortSignal,
  ): Promise<void> {
    const copies = this.repositoryTokenCopies;
    if (!copies || namespace.id !== ref.namespaceId) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    const client = this.backend.client.clientForNamespace(namespace.name);
    const workspace = openShellWorkspaceName(namespace);
    const name = openShellRepositoryTokenProviderName(ref.credentialSourceId, ref.revisionId);
    const source = {
      kind: "credential_source" as const,
      id: ref.credentialSourceId,
      namespaceId: ref.namespaceId,
    };
    await retireOccTokenServiceProviderCopy({ client, workspace, name, source, signal });
    if (
      (await client.getWorkspace(workspace, signal)) &&
      (await client.listProviders(workspace, signal)).some((provider) => provider.name === name)
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    await copies.retire(ref);
  }

  private routes(policy: DeploymentPolicy, revision: CredentialDeploymentContext["revision"]) {
    try {
      return narrowOpenShellRepositoryRoutes(
        revision,
        compileOpenShellCredentialPolicy(policy, undefined, this.nativeSourceOwner, revision)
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
    sandbox: OpenShellSandboxResponse,
    currentPolicy: unknown,
    routes: readonly OpenShellCredentialRoute[],
  ) {
    // A managed Sandbox keeps its original spec.policy across stopped replacements.
    // Rebuild the revision's idle policy from the observed policy and verify the
    // same fixed rules that the Sandbox recorded before attaching Providers.
    const baseline = asRecord(
      this.sandbox.workspaceStorage === "provider" ? currentPolicy : sandbox.spec?.policy,
    );
    if (
      !baseline ||
      context.revision.sandboxPolicy?.driverId !== this.sandbox.id ||
      context.revision.sandboxPolicy.implementation !== this.sandbox.implementation
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    let policies;
    try {
      policies = openShellRepositoryDeploymentPolicy(
        context.revision,
        baseline,
        routes,
        this.nativeSourceOwner,
      );
    } catch {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
    this.requireRepositoryBaseline(sandbox, policies.idle);
    return policies;
  }

  private requireRepositoryBaseline(
    sandbox: OpenShellSandboxResponse,
    idle: Readonly<Record<string, unknown>>,
  ): void {
    if (
      this.sandbox.workspaceStorage === "provider" &&
      !matchesManagedPolicyBaseline(sandbox, idle)
    ) {
      throw new OpenShellCredentialDeliveryRefusedError();
    }
  }

  private async repositoryPolicyBeforeDelivery(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
    target: Awaited<ReturnType<OpenShellCredentialProxyDriver["readSandboxTarget"]>>,
    routes: readonly OpenShellCredentialRoute[],
  ) {
    if (!target.client.getPolicyStatus || !target.client.updatePolicy) {
      throw new DependencyUnavailableError("The combined credential policy is unavailable.");
    }
    const status = await target.client.getPolicyStatus(
      { workspace: target.workspace, sandbox: target.name },
      context.signal,
    );
    const policies = this.repositoryPolicies(context, target.sandbox, status.policy, routes);
    requireLoadedRepositoryPolicy(status, policies);
    const after = await this.readSandboxTarget(context, expected);
    this.requireRepositoryBaseline(after.sandbox, policies.idle);
    return policies;
  }

  private async removeStoppedCredentialRoutes(
    context: CredentialDeploymentContext,
    expected: CredentialDeploymentConfiguration,
    target: Awaited<ReturnType<OpenShellCredentialProxyDriver["readSandboxTarget"]>>,
    providers: ReadonlySet<string>,
    routes: readonly OpenShellCredentialRoute[],
  ): Promise<void> {
    const { client, sandbox } = target;
    const stopped = (value: OpenShellSandboxResponse) =>
      value.phase === "SANDBOX_PHASE_STOPPED" || value.phase === 7;
    if (!stopped(sandbox) || !client.getPolicyStatus || !client.updatePolicy) {
      throw new DependencyUnavailableError("The stopped Sandbox policy cannot be reduced.");
    }
    const request = openShellWithdrawalRequest(sandbox);
    const { policy } = await client.getPolicyStatus(request, context.signal);
    const networks = asRecord(policy.network_policies) ?? {};
    const remaining = { ...networks };
    // Signed downloads have no Provider. Retire their exact admitted group with the Repository.
    if (
      context.revision.sandboxPolicy?.deploymentGrants?.some(
        ({ bindingRef }) => bindingRef === "repository",
      ) &&
      routes.some(
        (route) => route.binding.consumer.kind === "repository" && providers.has(route.provider),
      )
    ) {
      let policies;
      try {
        policies = this.repositoryPolicies(context, sandbox, policy, routes);
      } catch (error) {
        if (!(error instanceof OpenShellCredentialDeliveryRefusedError)) {
          throw error;
        }
        // A stored policy that fails the revision check is a withdrawal conflict.
        throw new SandboxNetworkPolicyConflictError(
          "The stored Repository download policy does not match the admitted revision.",
        );
      }
      const { combined, repositoryPublicRuleNames } = policies;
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
              !Array.isArray(asRecord(entry)?.ports) ||
              (asRecord(entry)!.ports as number[]).some((port) =>
                openShellNetworkRouteMayOverlap(remaining, { host, port }),
              )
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
    const request = openShellWithdrawalRequest(target.sandbox);
    const current = await client.getPolicyStatus(request, context.signal);
    const {
      combined: admitted,
      deploymentRuleBindings,
      metadataFallbacks,
    } = this.repositoryPolicies(context, target.sandbox, current.policy, routes);
    const admittedNetworks = asRecord(admitted.network_policies);
    const currentNetworks = asRecord(asRecord(current.policy)?.network_policies);
    if (
      !admittedNetworks ||
      !currentNetworks ||
      current.state !== "POLICY_STATUS_LOADED" ||
      current.activeVersion !== current.version
    ) {
      throw new DependencyUnavailableError("The current combined credential policy is not loaded.");
    }
    const { reduced, retained, overlapsSelected } = reduceStagedCredentialPolicy(
      admitted,
      current.policy,
      routes,
      bindingRef,
      deploymentRuleBindings,
      metadataFallbacks,
    );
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
    const effective = await client.getSandboxConfig(
      target.workspace,
      target.name,
      context.signal,
      request,
    );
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
      overlapsSelected(effectiveNetworks)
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

function assertProviderStatusReady(
  status: OpenShellSandboxProviderStatus,
  expected: {
    readonly kind: "PROVIDER_MUTATION_KIND_UPDATE" | "PROVIDER_MUTATION_KIND_OBSERVE";
    readonly workspace: string;
    readonly sandboxId: string | undefined;
    readonly sandboxName: string;
    readonly provider: {
      readonly id: string;
      readonly name: string;
      readonly resourceVersion: string;
    };
    readonly receiptId?: string;
    readonly attachmentEpoch: unknown;
    readonly providerEnvRevision: unknown;
    readonly configRevision: unknown;
    readonly policyHash: unknown;
    readonly mainProcessInstanceId: string | undefined;
  },
): OpenShellProviderDesiredIdentity {
  const desired = status.receipt?.desired;
  const observed = status.observed;
  const unspecified = "PROVIDER_READINESS_REASON_UNSPECIFIED";
  if (
    status.state !== "PROVIDER_READINESS_STATE_READY" ||
    (status.reason !== undefined && status.reason !== unspecified) ||
    status.receipt?.kind !== expected.kind ||
    !status.receipt.receiptId ||
    (expected.receiptId !== undefined &&
      (status.receipt.receiptId !== expected.receiptId ||
        status.completedOperationId !== expected.receiptId)) ||
    status.receipt.workspace !== expected.workspace ||
    status.receipt.provider !== expected.provider.name ||
    !desired ||
    desired.sandboxId !== expected.sandboxId ||
    desired.sandbox !== expected.sandboxName ||
    desired.providerId !== expected.provider.id ||
    desired.providerResourceVersion !== expected.provider.resourceVersion ||
    !desired.attachmentEpoch ||
    desired.attachmentEpoch !== expected.attachmentEpoch ||
    !positiveRevision(desired.providerEnvRevision) ||
    desired.providerEnvRevision !== expected.providerEnvRevision ||
    !positiveRevision(desired.configRevision) ||
    desired.configRevision !== expected.configRevision ||
    !/^[0-9a-f]{64}$/.test(desired.policyHash) ||
    desired.policyHash !== expected.policyHash ||
    !observed?.sessionId ||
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
    status.networkInstanceId !== expected.mainProcessInstanceId ||
    !validObservationTimes(status.observedTime, status.evaluatedTime)
  ) {
    throw new OpenShellCredentialDeliveryRefusedError();
  }
  return desired;
}

/**
 * True when OpenShell reports FAILED for exactly this snapshot. A receipt recorded without a
 * consistent snapshot has no matching revisions. WITHHELD can clear when a refresh completes,
 * so the next check decides it.
 */
function providerStatusFailedOnSnapshot(
  status: OpenShellSandboxProviderStatus,
  provider: { readonly id: string; readonly resourceVersion: string },
  config: {
    readonly provider_attachment_epoch?: unknown;
    readonly provider_env_revision?: unknown;
    readonly config_revision?: unknown;
    readonly policy_hash?: unknown;
  },
): boolean {
  const desired = status.receipt?.desired;
  return (
    status.state === "PROVIDER_READINESS_STATE_FAILED" &&
    desired !== undefined &&
    desired.providerId === provider.id &&
    desired.providerResourceVersion === provider.resourceVersion &&
    desired.attachmentEpoch === config.provider_attachment_epoch &&
    desired.providerEnvRevision === config.provider_env_revision &&
    desired.configRevision === config.config_revision &&
    desired.policyHash === config.policy_hash
  );
}

function positivePolicyVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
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
