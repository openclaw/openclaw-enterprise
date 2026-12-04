import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import {
  credentialSourceMatchesSnapshot,
  isNativeStagedRepositoryRevision,
  revisionCredentialSourceSnapshot,
  type Agent,
  type AgentRevision,
  type ComputeDriver,
  type GitHubAppInstallationCredentialSource,
  type PrivateSecretStore,
  type StoredCredentialSource,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import {
  CredentialDeliveryFailedError,
  CredentialWithdrawalRefusedError,
  ResourceStateConflictError,
  DependencyUnavailableError,
  repositoryAccessAuthorizesStagedRevision,
  repositoryCleanupWorkKey,
  repositoryRemovalWorkKey,
  repositoryRetirementWorkKey,
  type OpenClawController,
  type PlatformStateStore,
} from "@openclaw-enterprise/occ";
import type { FastifyInstance } from "fastify";

import { OAuthAccountTokens } from "../backends/token-service/oauth-connection.ts";
import { OpenShellCredentialProxyDriver } from "../drivers/credential-proxy/openshell/driver.ts";
import {
  kubernetesNamespaceName,
  sameStagedDriverAcrossConfiguration,
} from "../drivers/compute/kubernetes/index.ts";
import { StrandsBoxSandboxDriver } from "../drivers/sandbox/strands-box/driver.ts";
import { StrandsBoxCredentialProxyDriver } from "../drivers/credential-proxy/strands-box/driver.ts";
import { OCCTokenServiceDriver } from "../drivers/token-service/occ/driver.ts";
import { KubernetesComputeDriver } from "../drivers/compute/kubernetes/index.ts";
import { refreshCodexOAuthGrant } from "../drivers/token-service/codex-device-authorization.ts";
import {
  createGitHubAppSourceIssuer,
  type GitHubAppIssuerOptions,
} from "../connections/github-app-issuer.ts";
import {
  admitGitHubAppSourceScope,
  type GitHubAppEnrollment,
} from "../connections/github-app-enrollment.ts";
import { createGitHubDiscovery } from "../connections/github-app-discovery.ts";
import { oauthIssuerOperations } from "../connections/oauth-issuer.ts";
import { supportsOpenShellRenewal } from "../drivers/token-service/openshell/refresh.ts";
import { OpenShellTokenServiceDriver } from "../drivers/token-service/openshell/driver.ts";
import type { InstallationRuntimeDrivers } from "./installation-config.ts";
import {
  resolveOpenShellRepositoryBinding,
  admitOpenShellRepositoryCredentials,
  stagedRepositoryRequestsApproved,
} from "./openshell-credential-admission.ts";
import { admitStrandsBoxRepositoryCredentials } from "./strands-box-credential-admission.ts";
import { emitOccLogEvent, type OccLogger } from "../logging.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The selected TokenService must be able to read the bound value for Compute. */
export function gatewayStartupSourceDelivery(
  drivers: InstallationRuntimeDrivers | undefined,
): (compute: ComputeDriver, owner: TokenServiceDriver) => boolean {
  return (compute, owner) => {
    const selection = drivers?.installation.drivers.token_service;
    return (
      compute === drivers?.computeDriver &&
      compute instanceof KubernetesComputeDriver &&
      owner.id === selection?.id &&
      owner.implementation === selection.implementation &&
      (owner instanceof OCCTokenServiceDriver ||
        (owner instanceof OpenShellTokenServiceDriver &&
          drivers.openShellTokenServiceBackend?.client.hasOperatorTls === true))
    );
  };
}

/** The marker belongs to the selected Secret Driver's private store ownership. */
async function credentialStoreIdentity(
  store: PrivateSecretStore,
  installationId: string,
  secretDriverId: string,
  role: "api" | "worker",
): Promise<string> {
  const ref = { installationId, id: `token-service-store-identity:${secretDriverId}` };
  const read = () => store.withValue(ref, async (value) => value);
  let value: string;
  try {
    value = await read();
  } catch (error) {
    if (role === "worker") {
      throw error;
    }
    try {
      await store.create(ref, randomUUID());
    } catch {
      // A concurrent startup or uncertain create must read the winning marker.
    }
    value = await read();
  }
  if (!uuid.test(value)) {
    throw new Error("The TokenService credential store identity is invalid.");
  }
  return value;
}

export function oauthIssuerForTokenService(drivers: InstallationRuntimeDrivers | undefined) {
  return drivers?.openShellTokenServiceBackend
    ? { ...oauthIssuerOperations, supportsRenewal: supportsOpenShellRenewal }
    : oauthIssuerOperations;
}

export function bindGitHubApp(
  controller: OpenClawController,
  owner: OCCTokenServiceDriver | OpenShellTokenServiceDriver,
  config: GitHubAppEnrollment | undefined,
  options?: GitHubAppIssuerOptions,
) {
  const issuer = createGitHubAppSourceIssuer(options);
  controller.bindGitHubApp(owner, {
    configured: config && {
      registration: issuer.registration(config.registry),
      resolveScope: (namespaceId, refs) => admitGitHubAppSourceScope(config, namespaceId, refs),
    },
    limits:
      owner instanceof OpenShellTokenServiceDriver
        ? { requiresSecretReveal: true, fixedTokenUrlLimit: 16 }
        : { requiresSecretReveal: false },
    validateKeyForStorage: owner.assertClientSecret.bind(owner),
    verifySigningKey: issuer.verifySigningKey,
    ...createGitHubDiscovery(issuer, owner.signClientAssertion.bind(owner)),
  });
}

/** Activate and install the selected TokenService owner. */
export async function installTokenServiceDriver(
  controller: OpenClawController,
  drivers: InstallationRuntimeDrivers | undefined,
  state: PlatformStateStore,
  options: {
    readonly role?: "api" | "worker";
    readonly githubAppIssuerOptions?: GitHubAppIssuerOptions;
    readonly logger?: OccLogger;
  } = {},
): Promise<OCCTokenServiceDriver | OpenShellTokenServiceDriver | undefined> {
  const selection = drivers?.installation.drivers.token_service;
  if (!selection || !drivers) {
    return;
  }
  const delivery = drivers.credentialDeliveryRegistration?.require("credential_proxy");
  const live = drivers.repositoryAdmission?.live;
  const githubApp = drivers.repositoryRegistry && {
    registry: drivers.repositoryRegistry,
    repositoryNetworkPolicyCeiling: drivers.installation.repositoryNetworkPolicyCeiling ?? [],
  };
  const policy = live ?? githubApp;
  if (selection.implementation === OpenShellTokenServiceDriver.implementation) {
    const backend = drivers.openShellTokenServiceBackend;
    if (!backend || !(delivery instanceof OpenShellCredentialProxyDriver)) {
      throw new Error("The OpenShell TokenService requires its paired native Credential Proxy.");
    }
    const storeIdentity = await OpenShellTokenServiceDriver.readStoreIdentity(
      backend,
      AbortSignal.timeout(30_000),
    );
    const instanceId = await controller.activateTokenServiceInstance(
      selection.id,
      `openshell:${backend.id}:${storeIdentity}`,
    );
    const owner = new OpenShellTokenServiceDriver({
      driverId: selection.id,
      tokenServiceInstanceId: instanceId,
      backend,
      storeIdentity,
      state,
      credentialProxy: delivery,
      ...(options.githubAppIssuerOptions && {
        githubAppIssuerOptions: options.githubAppIssuerOptions,
      }),
      ...(policy && { githubApp: policy }),
      resolveConnectionClient: controller.resolveConnectionClient.bind(controller),
      resolveNamespace: async (namespace) => {
        const placed = await drivers.computeDriver.resolveSandboxNamespace?.(namespace);
        if (!placed) {
          throw new DependencyUnavailableError(
            "The OpenShell TokenService Namespace placement is unavailable.",
          );
        }
        return placed;
      },
    });
    delivery.bindNativeSourceResolver((sourceRef, signal, purpose) =>
      owner.resolveNativeProvider(
        { sourceRef, tokenServiceInstanceId: instanceId },
        signal,
        purpose,
      ),
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);
    bindGitHubApp(controller, owner, githubApp, options.githubAppIssuerOptions);
    return owner;
  }
  const store = drivers.secretDriver.privateSecrets;
  const role = options.role ?? "api";
  if (!store) {
    throw new Error("The OCC TokenService requires a private credential store.");
  }
  const storeIdentity = await credentialStoreIdentity(
    store,
    controller.installation.id,
    drivers.secretDriver.id,
    role,
  );
  const instanceId = await controller.activateTokenServiceInstance(selection.id, storeIdentity);
  const owner: OCCTokenServiceDriver = new OCCTokenServiceDriver(
    selection.id,
    controller.installation.id,
    store,
    instanceId,
    state,
    delivery,
    new OAuthAccountTokens(
      state,
      store,
      controller.resolveConnectionClient.bind(controller),
      refreshCodexOAuthGrant,
      role === "worker" || delivery === undefined
        ? undefined
        : async (ref, version, signal) => {
            const sourceRef = {
              kind: "credential_source" as const,
              namespaceId: ref.namespaceId,
              id: ref.sourceId,
            };
            try {
              if (delivery.notifyCredentialUpdated === undefined) {
                throw new Error("The selected Credential Proxy cannot deliver a renewal.");
              }
              await delivery.notifyCredentialUpdated(
                { sourceRef, version },
                () =>
                  owner.resolveCredential(
                    { sourceRef, tokenServiceInstanceId: instanceId },
                    signal,
                  ),
                signal,
              );
            } catch {
              throw new CredentialDeliveryFailedError();
            }
          },
      role,
    ),
    options.githubAppIssuerOptions,
    policy,
    delivery instanceof StrandsBoxCredentialProxyDriver,
  );
  controller.registerDriver(owner);
  controller.selectDriver("token_service", owner.id);
  bindGitHubApp(controller, owner, githubApp, options.githubAppIssuerOptions);

  const resolveBinding = (input: Parameters<typeof resolveOpenShellRepositoryBinding>[1]) =>
    resolveOpenShellRepositoryBinding(drivers.repositoryRegistry, input);

  // A repository can lose a route while the shared token's aggregate permissions stay
  // the same. Recompute the allowed requests before each delivery to a running revision.
  async function repositoryDeliveryApproved(
    namespaceId: string,
    revision: Readonly<AgentRevision>,
    source: Readonly<GitHubAppInstallationCredentialSource>,
    bindingRef: string,
    sandbox: StrandsBoxSandboxDriver | "openshell",
  ) {
    const current = live
      ? await state.read((view) =>
          live(view, source.namespaceId, source.credentialClientId, source.scope.installationId),
        )
      : githubApp;
    if (!current || !revision.credentialDeployment) {
      return false;
    }
    const selection = {
      namespaceId,
      source,
      bindings: revision.repositoryCredentials?.bindings ?? [],
      grants: revision.sandboxPolicy?.repositoryNetworkPolicy?.grants ?? [],
      ceiling: current.repositoryNetworkPolicyCeiling,
    };
    const approved =
      sandbox === "openshell"
        ? admitOpenShellRepositoryCredentials(current.registry, selection)
        : admitStrandsBoxRepositoryCredentials(current.registry, { ...selection, sandbox });
    return stagedRepositoryRequestsApproved(
      revision.credentialDeployment,
      bindingRef,
      approved?.credentialRequests,
    );
  }

  if (delivery instanceof StrandsBoxCredentialProxyDriver) {
    const sandbox = drivers.credentialDeliveryRegistration!.require("sandbox");
    const grant = sandbox instanceof StrandsBoxSandboxDriver && sandbox.agentModelGrant;
    if (!grant) {
      throw new DependencyUnavailableError("The selected delivery pair has no Agent grant.");
    }
    owner.bindStaticUpdateGuard(async (sourceRef, agents, signal, revisions) => {
      if (kubernetesNamespaceName(sourceRef.namespaceId) === grant.namespace) {
        const agent = await agents.findAgent(sourceRef.namespaceId, grant.agentId);
        if (agent?.desiredRuntimeState === "running" || agent?.activeRevisionId !== undefined) {
          let referenced =
            sourceRef.id === grant.sourceId ||
            agent.credentialSources?.some(({ sourceId }) => sourceId === sourceRef.id) === true;
          if (!referenced && agent.activeRevisionId !== undefined) {
            const activeRevision = revisions
              ? await revisions.findRevision(
                  sourceRef.namespaceId,
                  grant.agentId,
                  agent.activeRevisionId,
                )
              : await state.read((view) =>
                  view.revisions.findRevision(
                    sourceRef.namespaceId,
                    grant.agentId,
                    agent.activeRevisionId!,
                  ),
                );
            referenced =
              activeRevision?.credentialSources?.some(
                ({ sourceId }) => sourceId === sourceRef.id,
              ) === true ||
              activeRevision?.credentialDeployment?.bindings.some(
                ({ sourceRef: bound }) => bound.id === sourceRef.id,
              ) === true;
          }
          if (referenced) {
            throw new ResourceStateConflictError(
              "Stop the approved Agent before replacing this static credential.",
            );
          }
        }
      }
      // Targets can outlive a changed grant or a cleared active pointer during Stop.
      try {
        await delivery.requireSourceUnused(sourceRef, signal);
      } catch (error) {
        if (error instanceof CredentialWithdrawalRefusedError) {
          throw new ResourceStateConflictError(
            "Retire the target before replacing its credential.",
          );
        }
        throw error;
      }
    });
    delivery.bindProjectionVerifier(async (source, projected, signal) => {
      const checkSelection = () =>
        source.tokenServiceInstanceId === instanceId &&
        controller.selectedDriver("sandbox") === sandbox &&
        controller.selectedDriver("credential_proxy") === delivery &&
        controller.selectedDriver("token_service") === owner
          ? undefined
          : { unavailable: "The selected delivery pair or TokenService changed." };
      const changed = checkSelection();
      if (changed) {
        return changed;
      }
      const check = await owner.verifySourceProjection(source, projected, signal);
      if (!("version" in check)) {
        return check;
      }
      return checkSelection() ?? { ...check, checkSelection };
    });
    if (role !== "worker") {
      delivery.bindRenewalAuthorizer(async (sourceRef, agentId, revisionId, signal) => {
        signal.throwIfAborted();
        if (
          controller.selectedDriver("sandbox") !== sandbox ||
          controller.selectedDriver("credential_proxy") !== delivery ||
          controller.selectedDriver("token_service") !== owner ||
          grant.agentId !== agentId ||
          grant.namespace !== kubernetesNamespaceName(sourceRef.namespaceId)
        ) {
          return false;
        }
        const withdrawalKeys = [
          repositoryRemovalWorkKey(revisionId),
          repositoryRetirementWorkKey(revisionId),
          repositoryCleanupWorkKey(revisionId, "expiry"),
        ] as const;
        const { namespace, agent, revision, withdrawals, source, repositoryWithdrawals } =
          await state.read(async (view) => ({
            namespace: await view.namespaces.findNamespace(sourceRef.namespaceId),
            agent: await view.agents.findAgent(sourceRef.namespaceId, agentId),
            revision: await view.revisions.findRevision(sourceRef.namespaceId, agentId, revisionId),
            withdrawals: await view.credentialSources.listCredentialWithdrawals(
              sourceRef.namespaceId,
              revisionId,
            ),
            source: await view.credentialSources.findCredentialSource(
              sourceRef.namespaceId,
              sourceRef.id,
            ),
            repositoryWithdrawals: await view.operations.findWorkByKeys(withdrawalKeys),
          }));
        signal.throwIfAborted();
        const deployment = revision?.credentialDeployment;
        const managedSource = source?.ownerCapability === "token_service" ? source : undefined;
        const isRepositorySource =
          managedSource?.type === "github-app-installation" && grant.allowRepositoryAccess === true;
        const oauth =
          managedSource?.type === "oauth2-refresh-token" &&
          managedSource.consent.revocationRequestedBy === undefined &&
          managedSource.consent.revokedAt === undefined
            ? managedSource
            : undefined;
        const isModelOAuthSource =
          oauth?.consent.kind === "builtin_codex" &&
          grant.sourceId === sourceRef.id &&
          deployment?.bindings.some(
            ({ consumer, sourceRef: bound }) =>
              consumer.kind === "model" && isDeepStrictEqual(bound, sourceRef),
          ) === true;
        const isDirectOAuthSource =
          oauth?.consent.kind === "connection_template" &&
          oauth.connectionTemplateId !== undefined &&
          revision !== undefined &&
          oauth.connectionTemplateId ===
            revisionCredentialSourceSnapshot(revision, sourceRef.id)?.connectionTemplate?.id &&
          deployment?.bindings.some(
            ({ consumer, sourceRef: bound }) =>
              consumer.kind === "credential_source" && bound.id === sourceRef.id,
          ) === true;
        const pushedBinding = deployment?.bindings.find(
          ({ sourceRef: bound }) =>
            bound.namespaceId === sourceRef.namespaceId && bound.id === sourceRef.id,
        );
        if (
          namespace?.status !== "ready" ||
          agent?.status !== "active" ||
          agent.desiredRuntimeState !== "running" ||
          agent.activeRevisionId !== revisionId ||
          revision?.servicePrincipalId !== agent.servicePrincipalId ||
          revision.executionAdmission.version !== 8 ||
          revision.executionAdmission.mode !== "standalone" ||
          revision.sandboxDriverId !== delivery.id ||
          deployment?.proxyDriverId !== delivery.id ||
          !isDeepStrictEqual(deployment.driver, drivers.credentialDeliveryRegistration?.ref) ||
          deployment.bindings.some(
            ({ sourceRef: bound }) => bound.namespaceId !== sourceRef.namespaceId,
          ) ||
          !pushedBinding ||
          source?.ownerCapability !== "token_service" ||
          source.state !== "ready" ||
          source.tokenServiceInstanceId !== instanceId ||
          (!isRepositorySource && !isDirectOAuthSource && !isModelOAuthSource) ||
          !credentialSourceMatchesSnapshot(
            source,
            revisionCredentialSourceSnapshot(revision, sourceRef.id),
          ) ||
          withdrawals.length > 0 ||
          withdrawalKeys.some((key) => repositoryWithdrawals.get(key) !== undefined)
        ) {
          return false;
        }
        if (source.type === "github-app-installation") {
          const recipient = deployment.bindings.find(
            ({ consumer, sourceRef: bound }) =>
              consumer.kind === "repository" && bound.id === source.id,
          );
          if (
            !recipient ||
            !isNativeStagedRepositoryRevision(revision) ||
            !repositoryAccessAuthorizesStagedRevision(
              agent.repositoryAccess,
              revision,
              source,
              resolveBinding,
            )
          ) {
            return false;
          }
          const approved = await repositoryDeliveryApproved(
            sourceRef.namespaceId,
            revision,
            source,
            recipient.bindingRef,
            sandbox,
          );
          if (!approved) {
            return false;
          }
        }
        const iam = controller.selectedDriver("iam");
        // Recheck live operate only on the pushed Source; any pending withdrawal on this revision
        // is already refused above.
        const decision = await iam.authorize({
          principalId: agent.servicePrincipalId,
          action: "operate",
          resource: pushedBinding.sourceRef,
        });
        if (decision.driverId !== iam.id || !decision.allowed) {
          return false;
        }
        signal.throwIfAborted();
        return true;
      });
    }
  }
  if (delivery instanceof OpenShellCredentialProxyDriver) {
    const { OpenShellCredentialDeliveryRefusedError } =
      await import("../drivers/credential-proxy/openshell/pushed-provider.ts");
    delivery.bindSourceVersionResolver((sourceRef, signal) =>
      owner.currentSourceVersion({ sourceRef, tokenServiceInstanceId: instanceId }, signal),
    );
    delivery.bindSourceNamespaceResolver(async (sourceRef, signal) => {
      signal.throwIfAborted();
      if (controller.selectedDriver("credential_proxy") !== delivery) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const { namespace, source } = await state.read(async (view) => ({
        namespace: await view.namespaces.findNamespace(sourceRef.namespaceId),
        source: await view.credentialSources.findCredentialSource(
          sourceRef.namespaceId,
          sourceRef.id,
        ),
      }));
      if (
        namespace?.status !== "ready" ||
        source?.ownerCapability !== "token_service" ||
        source.state !== "ready" ||
        source.tokenServiceInstanceId !== instanceId ||
        controller.selectedDriver("token_service") !== owner
      ) {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      const compute = controller.selectedDriver("compute");
      const placed = await compute.resolveSandboxNamespace?.(namespace);
      signal.throwIfAborted();
      if (placed?.id !== sourceRef.namespaceId || placed.status !== "ready") {
        throw new OpenShellCredentialDeliveryRefusedError();
      }
      return placed;
    });
    if (role !== "worker") {
      delivery.bindSourceRevisionResolver(async (sourceRef, agentId, revisionId, signal) => {
        function refuseDelivery(
          reason: string,
          event:
            | "git-source.delivery-recipient-warning"
            | "credential-source.delivery-recipient-warning" = "git-source.delivery-recipient-warning",
        ): never {
          if (options.logger !== undefined) {
            emitOccLogEvent(options.logger, {
              event,
              code: "CREDENTIAL_DELIVERY_REFUSED",
              namespaceId: sourceRef.namespaceId,
              agentId,
              revisionId,
              reason,
            });
          }
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        signal.throwIfAborted();
        if (
          controller.selectedDriver("credential_proxy") !== delivery ||
          controller.selectedDriver("token_service") !== owner
        ) {
          refuseDelivery("delivery_owner_changed");
        }
        const withdrawalKeys = [
          repositoryRemovalWorkKey(revisionId),
          repositoryRetirementWorkKey(revisionId),
          repositoryCleanupWorkKey(revisionId, "expiry"),
        ] as const;
        const deliveryId = delivery.id;
        const deliveryDriverRef = drivers.credentialDeliveryRegistration?.ref;
        function activeStagedBindings(
          candidateAgent: Readonly<Agent> | undefined,
          candidateRevision: Readonly<AgentRevision> | undefined,
          candidateSource: Readonly<StoredCredentialSource> | undefined,
          candidateWithdrawals: readonly Readonly<{ credentialSourceId: string }>[],
          requireRunning: boolean,
        ) {
          const candidateDeployment = candidateRevision?.credentialDeployment;
          if (
            candidateAgent?.status !== "active" ||
            (requireRunning && candidateAgent.desiredRuntimeState !== "running") ||
            candidateAgent.activeRevisionId !== revisionId ||
            candidateRevision?.servicePrincipalId !== candidateAgent.servicePrincipalId ||
            candidateRevision.executionAdmission.version !== 8 ||
            candidateRevision.executionAdmission.mode !== "standalone" ||
            candidateRevision.sandboxDriverId !== deliveryId ||
            candidateDeployment?.proxyDriverId !== deliveryId ||
            // A Driver configuration change does not withdraw a running revision's authority.
            !sameStagedDriverAcrossConfiguration(candidateDeployment.driver, deliveryDriverRef) ||
            candidateDeployment.bindings.some(
              ({ sourceRef: bound }) => bound.namespaceId !== sourceRef.namespaceId,
            ) ||
            candidateSource?.ownerCapability !== "token_service" ||
            candidateSource.state !== "ready" ||
            candidateSource.tokenServiceInstanceId !== instanceId ||
            !credentialSourceMatchesSnapshot(
              candidateSource,
              revisionCredentialSourceSnapshot(candidateRevision, sourceRef.id),
            )
          ) {
            return undefined;
          }
          const withdrawn = new Set(
            candidateWithdrawals.map(({ credentialSourceId }) => credentialSourceId),
          );
          return {
            agent: candidateAgent,
            revision: candidateRevision,
            source: candidateSource,
            activeBindings: candidateDeployment.bindings.filter(
              ({ sourceRef: bound }) => !withdrawn.has(bound.id),
            ),
          };
        }
        const { agent, revision, withdrawals, source, repositoryWithdrawals } = await state.read(
          async (view) => ({
            agent: await view.agents.findAgent(sourceRef.namespaceId, agentId),
            revision: await view.revisions.findRevision(sourceRef.namespaceId, agentId, revisionId),
            withdrawals: await view.credentialSources.listCredentialWithdrawals(
              sourceRef.namespaceId,
              revisionId,
            ),
            source: await view.credentialSources.findCredentialSource(
              sourceRef.namespaceId,
              sourceRef.id,
            ),
            repositoryWithdrawals: await view.operations.findWorkByKeys(withdrawalKeys),
          }),
        );
        const warningEvent =
          source !== undefined &&
          source.ownerCapability === "token_service" &&
          source.type !== "github-app-installation"
            ? ("credential-source.delivery-recipient-warning" as const)
            : ("git-source.delivery-recipient-warning" as const);
        const resolved = activeStagedBindings(agent, revision, source, withdrawals, true);
        if (!resolved) {
          refuseDelivery("revision_or_source_invalid", warningEvent);
        }
        const { activeBindings } = resolved;
        if (resolved.source.type === "github-app-installation") {
          if (!isNativeStagedRepositoryRevision(resolved.revision)) {
            refuseDelivery("revision_or_source_invalid");
          }
          const recipient = activeBindings.find(
            ({ sourceRef: bound, consumer }) =>
              consumer.kind === "repository" && bound.id === sourceRef.id,
          );
          if (
            !recipient ||
            withdrawalKeys.some((key) => repositoryWithdrawals.get(key) !== undefined)
          ) {
            refuseDelivery("repository_withdrawal_pending");
          }
          if (
            !repositoryAccessAuthorizesStagedRevision(
              resolved.agent.repositoryAccess,
              resolved.revision,
              resolved.source,
              resolveBinding,
            )
          ) {
            // Pre-existing running revisions whose saved draft narrowed without queued withdrawal work
            // would otherwise block shared-Source renewal indefinitely. Enqueue finite withdrawal
            // idempotently under Namespace/Agent locks so the Worker detaches this recipient and
            // authorized peers resume renewal automatically, while keeping this renewal refused.
            signal.throwIfAborted();
            await state.transact(
              async (unit) => {
                const lockedNamespace = await unit.namespaces.lockNamespace(sourceRef.namespaceId);
                if (lockedNamespace?.status !== "ready") {
                  return;
                }
                const lockedAgent = await unit.agents.lockAgent(sourceRef.namespaceId, agentId);
                const lockedRevision = await unit.revisions.findRevision(
                  sourceRef.namespaceId,
                  agentId,
                  revisionId,
                );
                const lockedSource = await unit.credentialSources.findCredentialSource(
                  sourceRef.namespaceId,
                  sourceRef.id,
                );
                const lockedWithdrawals = await unit.credentialSources.listCredentialWithdrawals(
                  sourceRef.namespaceId,
                  revisionId,
                );
                const lockedRepositoryWithdrawals =
                  await unit.operations.findWorkByKeys(withdrawalKeys);
                const locked = activeStagedBindings(
                  lockedAgent,
                  lockedRevision,
                  lockedSource,
                  lockedWithdrawals,
                  false,
                );
                if (
                  !locked ||
                  locked.source.type !== "github-app-installation" ||
                  !isNativeStagedRepositoryRevision(locked.revision) ||
                  locked.revision.repositoryCredentials?.standingApprovalId !== undefined ||
                  !locked.activeBindings.some(
                    ({ sourceRef: bound, consumer }) =>
                      consumer.kind === "repository" && bound.id === sourceRef.id,
                  ) ||
                  withdrawalKeys.some(
                    (key) => lockedRepositoryWithdrawals.get(key) !== undefined,
                  ) ||
                  controller.selectedDriver("credential_proxy") !== delivery ||
                  controller.selectedDriver("token_service") !== owner ||
                  repositoryAccessAuthorizesStagedRevision(
                    locked.agent.repositoryAccess,
                    locked.revision,
                    locked.source,
                    resolveBinding,
                  )
                ) {
                  return;
                }
                signal.throwIfAborted();
                await unit.repositorySessions.withdrawFinite(
                  { namespaceId: sourceRef.namespaceId, agentId, revisionId },
                  new Date().toISOString(),
                );
              },
              { readCommitted: true },
            );
            refuseDelivery("repository_access_revoked");
          }
          const approved = await repositoryDeliveryApproved(
            sourceRef.namespaceId,
            resolved.revision,
            resolved.source,
            recipient.bindingRef,
            "openshell",
          );
          if (!approved) {
            refuseDelivery("repository_policy_changed");
          }
        } else if (resolved.source.type === "oauth2-refresh-token") {
          if (
            resolved.source.consent.revocationRequestedBy !== undefined ||
            resolved.source.consent.revokedAt !== undefined
          ) {
            refuseDelivery("oauth_consent_revoked", warningEvent);
          }
          if (
            resolved.source.consent.kind === "connection_template" &&
            resolved.source.connectionTemplateId !==
              revisionCredentialSourceSnapshot(resolved.revision, sourceRef.id)?.connectionTemplate
                ?.id
          ) {
            refuseDelivery("revision_or_source_invalid", warningEvent);
          }
          if (!activeBindings.some(({ sourceRef: bound }) => bound.id === sourceRef.id)) {
            refuseDelivery("credential_withdrawal_pending", warningEvent);
          }
        } else if (resolved.source.type === "static") {
          if (!activeBindings.some(({ sourceRef: bound }) => bound.id === sourceRef.id)) {
            refuseDelivery("credential_withdrawal_pending", warningEvent);
          }
        } else {
          refuseDelivery("revision_or_source_invalid", warningEvent);
        }
        const iam = controller.selectedDriver("iam");
        // A static or OAuth push checks only the pushed Source: a recipient's lost grant on
        // another Source is that Source's withdrawal, not a reason to stop its peers' rotation.
        const authorizedBindings =
          resolved.source.type === "github-app-installation"
            ? activeBindings
            : activeBindings.filter(({ sourceRef: bound }) => bound.id === sourceRef.id);
        for (const { sourceRef: bound } of authorizedBindings) {
          const decision = await iam.authorize({
            principalId: resolved.agent.servicePrincipalId,
            action: "operate",
            resource: bound,
          });
          if (decision.driverId !== iam.id || !decision.allowed) {
            refuseDelivery("iam_authorization_denied", warningEvent);
          }
        }
        signal.throwIfAborted();
        return {
          revision: resolved.revision,
          activeBindingRefs: new Set(activeBindings.map(({ bindingRef }) => bindingRef)),
        };
      });
    }
  }
  return owner;
}

/** Only the OCC owner needs an API renewal loop. */
export function scheduleTokenServiceMaintenance(
  app: FastifyInstance,
  owner: OCCTokenServiceDriver | OpenShellTokenServiceDriver,
  controller: OpenClawController,
  logger?: OccLogger,
): () => Promise<void> {
  const stop = new AbortController();
  let running: Promise<void> | undefined;
  app.addHook("onReady", async () => {
    const tasks = [cleanupSources(controller, stop.signal, logger)];
    if (owner instanceof OCCTokenServiceDriver) {
      tasks.push(
        maintainSources(owner.maintainGitSources.bind(owner), "git-source", stop.signal, logger),
        maintainSources(
          owner.maintainOAuthSources.bind(owner),
          "oauth-source",
          stop.signal,
          logger,
        ),
      );
    }
    running = Promise.all(tasks).then(() => undefined);
  });
  return async () => {
    stop.abort();
    await running;
  };
}

// Run with the same custody permissions as an explicit Source deletion.
async function cleanupSources(
  controller: OpenClawController,
  stop: AbortSignal,
  logger?: OccLogger,
) {
  while (!stop.aborted) {
    try {
      await controller.cleanupDeploymentSources();
    } catch {
      if (logger) {
        emitOccLogEvent(logger, {
          event: "git-source.maintenance-failed",
          code: "GIT_SOURCE_SCAN_FAILED",
        });
      }
    }
    await delay(30_000, undefined, { signal: stop, ref: false }).catch(() => undefined);
  }
}

async function maintainSources(
  maintain: OCCTokenServiceDriver["maintainGitSources"],
  kind: "git-source" | "oauth-source",
  stop: AbortSignal,
  logger: OccLogger | undefined,
): Promise<void> {
  const batchSize = 4;
  const renewalFailed =
    kind === "git-source" ? "GIT_SOURCE_RENEWAL_FAILED" : "OAUTH_SOURCE_RENEWAL_FAILED";
  const scanFailed = kind === "git-source" ? "GIT_SOURCE_SCAN_FAILED" : "OAUTH_SOURCE_SCAN_FAILED";
  let cursor: string | undefined;
  while (!stop.aborted) {
    try {
      const result = await maintain(batchSize, cursor);
      if (logger && (result.failed || result.deliveryFailed)) {
        emitOccLogEvent(logger, {
          event: `${kind}.maintenance-failed`,
          code: result.failed ? renewalFailed : "CREDENTIAL_DELIVERY_FAILED",
        });
      }
      cursor = result.cursor;
      if (cursor !== undefined) {
        continue;
      }
    } catch {
      if (logger) {
        emitOccLogEvent(logger, {
          event: `${kind}.maintenance-failed`,
          code: scanFailed,
        });
      }
    }
    try {
      await delay(5_000, undefined, { signal: stop, ref: false });
    } catch {
      return;
    }
  }
}
