import {
  resolveGitHubRepositorySourceBinding,
  admitGitHubRepositoryCredentials,
  stagedRepositoryAccessApproved,
} from "./github-repository-admission.ts";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  isNativeStagedRepositoryRevision,
  revisionCredentialSourceSnapshot,
  type AgentRevision,
  type ComputeDriver,
  type GitHubAppInstallationCredentialSource,
  type SecretDriver,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import {
  clientRegistration,
  CredentialWithdrawalRefusedError,
  ResourceStateConflictError,
  SecretBackendMissingError,
  DependencyUnavailableError,
  repositoryAccessAuthorizesStagedRevision,
  type OpenClawController,
  type PlatformStateStore,
} from "@openclaw-enterprise/occ";
import { raceAbortSignal } from "@openclaw-enterprise/utils";
import type { FastifyInstance } from "fastify";

import { withIndependentComputeAbortSignal } from "../drivers/compute/operation-context.ts";
import { RenewableAccessTokens } from "../backends/token-service/oauth-connection.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
  sameStagedDriverAcrossConfiguration,
} from "../drivers/compute/kubernetes/index.ts";
import { validateStockRevision } from "../drivers/sandbox/strands-box/model.ts";
import { OCCTokenServiceDriver } from "../drivers/token-service/occ/driver.ts";
import { withComputeAbortSignal } from "../drivers/compute/operation-context.ts";
import { refreshCodexOAuthGrant } from "../drivers/token-service/codex-device-authorization.ts";
import {
  createGitHubAppSourceIssuer,
  type GitHubAppIssuerOptions,
  type GitHubAppSourceIssuer,
  type GitHubSigningClient,
} from "../connections/github-app-issuer.ts";
import {
  admitGitHubAppSourceScope,
  type GitHubAppEnrollment,
  type GitHubAppPolicy,
  requireInstallationTokenUrl,
} from "../connections/github-app-enrollment.ts";
import {
  resolveGitHubBotIdentity,
  type ClientIdentityLookup,
} from "../drivers/repo/github/commit-identity.ts";
import { resolveSelectedRepositoryScope } from "../drivers/repo/github/access/registry.ts";
import { createGitHubDiscovery } from "../connections/github-app-discovery.ts";
import { OpenShellTokenServiceDriver } from "../drivers/token-service/openshell/driver.ts";
import type { InstallationRuntimeDrivers } from "./installation-config.ts";
import { requireCredentialProxySelection } from "./sandbox-drivers.ts";
import {
  createStagedRecipientAuthority,
  type DeliveryRecipientWarningEvent,
} from "./staged-recipient-authority.ts";

import { emitOccLogEvent, type OccLogger } from "../logging.ts";
import { MissingTokenServiceMarkerError } from "../startup-failure.ts";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STATIC_UPDATE_PROBE_TIMEOUT_MS = 15_000;

/** The Worker must be able to read the bound value for Compute. */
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

/** The marker identifies the selected Secret Driver's credential storage. */
async function credentialStoreIdentity(
  store: SecretDriver,
  installationId: string,
  role: "api" | "worker",
): Promise<string> {
  const ref = { installationId, id: `token-service-store-identity:${store.id}` };
  const read = () => store.withValue(ref, async (value) => value);
  let value: string;
  try {
    value = await read();
  } catch (error) {
    if (role === "worker") {
      if (error instanceof SecretBackendMissingError) {
        throw new MissingTokenServiceMarkerError("The TokenService store marker is missing.");
      }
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

/** Recheck the launch bindings before signing. Never hold a database read across GitHub calls. */
function createClientIdentityLookup(
  state: PlatformStateStore,
  policy: GitHubAppPolicy,
  issuer: GitHubAppSourceIssuer,
  sign: (client: GitHubSigningClient, signal: AbortSignal) => Promise<string>,
): ClientIdentityLookup {
  const live = typeof policy === "function";
  return async (source, namespaceId, bindings, signal) => {
    const { credentialClientId, installationId } = source;
    const client = await state.read(async (view) => {
      const current = live
        ? await policy(view, namespaceId, credentialClientId, installationId)
        : policy;
      const saved = await view.credentialClients.find(credentialClientId);
      if (
        !current ||
        saved?.kind !== "github-app" ||
        (saved.namespaceId !== undefined && saved.namespaceId !== namespaceId) ||
        saved.appId !== current.registry.appId ||
        installationId !== current.registry.githubInstallationId ||
        (saved.githubOrigin !== undefined && saved.githubOrigin !== issuer.origin)
      ) {
        throw new ResourceStateConflictError("The GitHub App no longer matches the grant.");
      }
      const selected = resolveSelectedRepositoryScope(current.registry, namespaceId, bindings);
      const access = selected.permissions.contents;
      if (selected.credentialSource !== undefined || (access !== "read" && access !== "write")) {
        return undefined;
      }
      requireInstallationTokenUrl(saved, issuer.installationTokenUrl(installationId), live);
      return clientRegistration(saved);
    });
    if (client?.kind !== "github-app") {
      return undefined;
    }
    signal.throwIfAborted();
    const jwt = await sign(client, signal);
    return resolveGitHubBotIdentity(issuer, client.appId, jwt, signal);
  };
}

export function bindGitHubApp(
  controller: OpenClawController,
  owner: OCCTokenServiceDriver | OpenShellTokenServiceDriver,
  config: GitHubAppEnrollment | undefined,
  options?: GitHubAppIssuerOptions,
) {
  const issuer = createGitHubAppSourceIssuer(options);
  controller.bindGitHubApp(owner, {
    configured:
      config?.registry.appId !== undefined
        ? {
            registration: issuer.registration(config.registry),
            resolveScope: (namespaceId, refs) =>
              admitGitHubAppSourceScope(config, namespaceId, refs),
          }
        : undefined,
    limits:
      owner instanceof OpenShellTokenServiceDriver
        ? { requiresSecretReveal: true, fixedTokenUrlLimit: 16 }
        : { requiresSecretReveal: false },
    validateKeyForStorage: owner.assertClientSecret.bind(owner),
    verifySigningKey: issuer.verifySigningKey,
    ...createGitHubDiscovery(issuer, owner.signClientAssertion.bind(owner)),
  });
  return issuer;
}

/** Only an absent provider selects GKE. A broken projection must never
 * switch issuance or renewal to another identity. */
export function readGoogleIdentity() {
  const provider = process.env.OCC_GOOGLE_WORKLOAD_IDENTITY_PROVIDER;
  return provider === undefined
    ? ("gke" as const)
    : { provider, file: "/var/run/secrets/google/token" };
}

/** Activate and install the selected TokenService owner. */
export async function installTokenServiceDriver(
  controller: OpenClawController,
  drivers: InstallationRuntimeDrivers | undefined,
  state: PlatformStateStore,
  options: {
    readonly role?: "api" | "worker";
    readonly repositoryTokenConfirmed?: (
      ref: import("@openclaw-enterprise/occ").RepositoryTokenCopyRef,
      version: string,
    ) => void;
    readonly githubAppIssuerOptions?: GitHubAppIssuerOptions;
    readonly logger?: OccLogger;
    readonly staticUpdateProbeTimeoutMs?: number;
  } = {},
): Promise<OCCTokenServiceDriver | OpenShellTokenServiceDriver | undefined> {
  const selection = drivers?.installation.drivers.token_service;
  if (!selection || !drivers) {
    return;
  }
  const delivery = drivers.credentialDeliveryRegistration?.require("credential_proxy");
  const pair = drivers.nativeCredentialDelivery;
  const live = drivers.repositoryAdmission?.live;
  const githubApp = drivers.repositoryRegistry && {
    registry: drivers.repositoryRegistry,
    repositoryNetworkPolicyCeiling: drivers.installation.repositoryNetworkPolicyCeiling ?? [],
  };
  const policy = live ?? githubApp;
  const admission = drivers.repositoryAdmission;
  function installGitHubApp(owner: OCCTokenServiceDriver | OpenShellTokenServiceDriver) {
    const issuer = bindGitHubApp(controller, owner, githubApp, options.githubAppIssuerOptions);
    if (options.role !== "worker" || !admission || !policy) {
      return;
    }
    admission.policy.bindClientIdentity(
      createClientIdentityLookup(state, policy, issuer, owner.signClientAssertion.bind(owner)),
    );
  }
  if (selection.implementation === OpenShellTokenServiceDriver.implementation) {
    const backend = drivers.openShellTokenServiceBackend;
    if (!backend || backend.drivers.token_service !== selection.id) {
      throw new Error("The OpenShell TokenService requires its configured Backend.");
    }
    const proxy = pair?.kind === "openshell" ? pair.proxy : undefined;
    if (
      delivery !== proxy ||
      (proxy && !proxy.canAttachNativeSources(drivers.sandboxDriver, backend))
    ) {
      throw new Error(
        "OpenShell native delivery requires the Sandbox and Proxy on the same Backend.",
      );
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
      ...(proxy && { credentialProxy: proxy }),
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
    proxy?.bindNativeSourceResolver((sourceRef, signal, purpose) =>
      owner.resolveNativeProvider(
        { sourceRef, tokenServiceInstanceId: instanceId },
        signal,
        purpose,
      ),
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);
    installGitHubApp(owner);
    return owner;
  }
  const store = drivers.secretDriver;
  if (!store) {
    throw new Error("OCC TokenService requires a Secret Driver.");
  }
  const role = options.role ?? "api";
  const storeIdentity = await credentialStoreIdentity(store, controller.installation.id, role);
  const instanceId = await controller.activateTokenServiceInstance(selection.id, storeIdentity);
  const owner: OCCTokenServiceDriver = new OCCTokenServiceDriver(
    selection.id,
    controller.installation.id,
    store,
    instanceId,
    state,
    delivery,
    new RenewableAccessTokens(
      state,
      store,
      controller.resolveConnectionClient.bind(controller),
      refreshCodexOAuthGrant,
      role === "worker" || delivery === undefined
        ? undefined
        : (ref, version, signal) =>
            owner.notifyCredentialUpdated(
              {
                sourceRef: {
                  kind: "credential_source",
                  namespaceId: ref.namespaceId,
                  id: ref.sourceId,
                },
                tokenServiceInstanceId: instanceId,
              },
              version,
              signal,
            ),
      {
        role,
        independentRecipients: pair?.kind === "strands-box",
        runRenewal: withIndependentComputeAbortSignal,
        ...(role === "api" && { readGoogleIdentity }),
      },
    ),
    options.githubAppIssuerOptions,
    policy,
    pair?.kind === "strands-box",
  );
  controller.registerDriver(owner);
  controller.selectDriver("token_service", owner.id);
  installGitHubApp(owner);

  const resolveBinding = (input: Parameters<typeof resolveGitHubRepositorySourceBinding>[1]) =>
    resolveGitHubRepositorySourceBinding(drivers.repositoryRegistry, input);

  // Both Proxies reauthorize each recipient before resolving a credential and
  // before updating its copy. Keep retirement independent of this delivery check.
  const currentSandboxNetwork = (revision: Readonly<AgentRevision>): boolean => {
    const compute = drivers.computeDriver;
    if (
      !(compute instanceof KubernetesComputeDriver) ||
      compute.id !== revision.compute.id ||
      controller.selectedDriver("compute") !== compute
    ) {
      return false;
    }
    try {
      compute.validateSandboxNetworkAdmission(revision);
      return true;
    } catch {
      return false;
    }
  };

  // A repository can lose a route while the shared token's aggregate permissions stay
  // the same. Recompute the allowed requests before each delivery to a running revision.
  async function repositoryDeliveryApproved(
    namespaceId: string,
    revision: Readonly<AgentRevision>,
    source: Readonly<GitHubAppInstallationCredentialSource>,
    bindingRef: string,
    sandbox: InstallationRuntimeDrivers["sandboxDriver"],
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
    const approved = admitGitHubRepositoryCredentials(current.registry, {
      ...selection,
      sandbox,
      enforceAdmissionOptOut: false,
    });
    return stagedRepositoryAccessApproved(revision, bindingRef, approved);
  }

  owner.bindStaticUpdateGuard(async (source, signal, revisions) => {
    await requireCredentialProxySelection(
      revisions,
      drivers.credentialDeliveryRegistration?.ref,
      source,
    );
    const box = pair?.kind === "strands-box" ? pair.proxy : undefined;
    const targets = await revisions.staticReplacementTargets(source, box !== undefined);
    if (targets.some((target) => target.inUse)) {
      throw new ResourceStateConflictError(
        "Stop all Agents using this static credential before replacing it.",
      );
    }
    // A failed or retiring interceptor can still hold its Compute-owned startup copy.
    if (targets.length > 0 || box) {
      const probeTimeout = AbortSignal.timeout(
        options.staticUpdateProbeTimeoutMs ?? STATIC_UPDATE_PROBE_TIMEOUT_MS,
      );
      const probeSignal = AbortSignal.any([signal, probeTimeout]);
      const runProbe = async <T>(work: () => Promise<T>): Promise<T> => {
        try {
          return await raceAbortSignal(probeSignal, work);
        } catch (error) {
          if (probeTimeout.aborted && !signal.aborted) {
            throw new DependencyUnavailableError(
              "Timed out verifying retirement of the static credential.",
            );
          }
          throw error;
        }
      };
      if (targets.length > 0) {
        const compute = drivers.computeDriver;
        if (
          !(compute instanceof KubernetesComputeDriver) ||
          targets.some((target) => compute.id !== target.computeId)
        ) {
          throw new DependencyUnavailableError("Cannot verify retirement of the model credential.");
        }
        if (
          await runProbe(() =>
            withComputeAbortSignal(probeSignal, () =>
              compute.hasStagedHarnessSecret(source.namespaceId, targets),
            ),
          )
        ) {
          throw new ResourceStateConflictError(
            "Retire the target before replacing its credential.",
          );
        }
      }
      if (box) {
        try {
          await runProbe(() => box.requireSourceUnused(source, probeSignal));
        } catch (error) {
          if (error instanceof CredentialWithdrawalRefusedError) {
            throw new ResourceStateConflictError(
              "Retire the target before replacing its credential.",
            );
          }
          throw error;
        }
      }
    }
  });

  if (pair?.kind === "strands-box") {
    const { sandbox, proxy: delivery } = pair;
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
      const authority = createStagedRecipientAuthority({
        state,
        controller,
        logger: options.logger,
        sandboxDriverId: sandbox.id,
        proxyDriverId: delivery.id,
        tokenServiceInstanceId: instanceId,
        deliveryDriverRef: drivers.credentialDeliveryRegistration?.ref,
        // Recheck authority against the frozen requests across Driver configuration changes.
        matchesDriver: sameStagedDriverAcrossConfiguration,
        defaultWarningEvent: "credential-source.delivery-recipient-warning",
        requireReadyNamespace: true,
      });
      delivery.bindRenewalAuthorizer(async (sourceRef, agentId, revisionId, signal) => {
        const refuseRenewal = (reason: string, event?: DeliveryRecipientWarningEvent): false => {
          authority.warn(sourceRef, agentId, revisionId, reason, event);
          return false;
        };
        signal.throwIfAborted();
        if (
          controller.selectedDriver("sandbox") !== sandbox ||
          controller.selectedDriver("credential_proxy") !== delivery ||
          controller.selectedDriver("token_service") !== owner ||
          sandbox.managedNamespace !== kubernetesNamespaceName(sourceRef.namespaceId)
        ) {
          return refuseRenewal("delivery_owner_changed");
        }
        const { snapshot, warningEvent, resolved, hasRepositoryWithdrawal } = await authority.read(
          sourceRef,
          agentId,
          revisionId,
        );
        signal.throwIfAborted();
        if (!resolved) {
          return refuseRenewal("revision_or_source_invalid", warningEvent);
        }
        const { agent, revision, deployment, source } = resolved;
        try {
          validateStockRevision(revision, sandbox.stockPolicyCapabilities);
        } catch {
          return refuseRenewal("revision_or_source_invalid", warningEvent);
        }
        const pushedBinding = deployment.bindings.find(
          ({ sourceRef: bound }) =>
            bound.namespaceId === sourceRef.namespaceId && bound.id === sourceRef.id,
        );
        const isRepositorySource = source.type === "github-app-installation";
        const isDirectToken =
          pushedBinding?.consumer.kind === "credential_source" &&
          (source.type === "gcp-workload-identity" ||
            (source.type === "oauth2-refresh-token" &&
              source.consent.kind === "connection_template" &&
              source.consent.revocationRequestedBy === undefined &&
              source.consent.revokedAt === undefined)) &&
          source.connectionTemplateId !== undefined &&
          source.connectionTemplateId ===
            revisionCredentialSourceSnapshot(revision, sourceRef.id)?.connectionTemplate?.id;
        if (!pushedBinding || (!isRepositorySource && !isDirectToken)) {
          return refuseRenewal("revision_or_source_invalid", warningEvent);
        }
        if (snapshot.withdrawals.length > 0 || hasRepositoryWithdrawal) {
          return refuseRenewal(
            isRepositorySource ? "repository_withdrawal_pending" : "credential_withdrawal_pending",
            warningEvent,
          );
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
            return refuseRenewal("repository_access_denied", warningEvent);
          }
          const approved = await repositoryDeliveryApproved(
            sourceRef.namespaceId,
            revision,
            source,
            recipient.bindingRef,
            sandbox,
          );
          if (!approved) {
            return refuseRenewal("repository_policy_changed", warningEvent);
          }
        }
        if (!currentSandboxNetwork(revision)) {
          return refuseRenewal("sandbox_network_changed", warningEvent);
        }
        // Recheck live operate only on the pushed Source; any pending withdrawal on this revision
        // is already refused above.
        if (!(await authority.authorize(agent.servicePrincipalId, [pushedBinding]))) {
          return refuseRenewal("iam_authorization_denied", warningEvent);
        }
        signal.throwIfAborted();
        return true;
      });
    }
  }
  if (pair?.kind === "openshell") {
    const { sandbox, proxy: delivery } = pair;
    const sandboxId = sandbox.id;
    if (role === "worker") {
      delivery.bindRepositoryTokenCopies({
        canWrite: (ref) =>
          state.read(({ credentialSources }) => credentialSources.repositoryTokenCopyCanWrite(ref)),
        begin: (ref, version, signal) =>
          state.transact(
            async ({ credentialSources }) => {
              const source = await credentialSources.lockCredentialSource(
                ref.namespaceId,
                ref.credentialSourceId,
              );
              if (
                source?.type !== "static" ||
                source.state !== "ready" ||
                source.tokenServiceInstanceId !== instanceId
              ) {
                return false;
              }
              if (
                (await owner.currentSourceVersion(
                  {
                    sourceRef: {
                      kind: "credential_source",
                      namespaceId: ref.namespaceId,
                      id: ref.credentialSourceId,
                    },
                    tokenServiceInstanceId: instanceId,
                  },
                  signal,
                  credentialSources,
                )) !== version
              ) {
                return false;
              }
              signal.throwIfAborted();
              return credentialSources.beginRepositoryTokenWrite(ref, version);
            },
            { readCommitted: true },
          ),
        settle: (ref, version, provider) =>
          state.transact(({ credentialSources }) =>
            credentialSources.settleRepositoryTokenWrite(ref, version, provider),
          ),
        confirm: async (ref, version) => {
          const confirmed = await state.transact(({ credentialSources }) =>
            credentialSources.confirmRepositoryTokenCopy(ref, version),
          );
          if (confirmed) {
            options.repositoryTokenConfirmed?.(ref, version);
          }
        },
        retire: async (ref) => {
          await state.transact(({ credentialSources }) =>
            credentialSources.retireRepositoryTokenCopy(ref),
          );
        },
      });
    }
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
        source?.state !== "ready" ||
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
      const authority = createStagedRecipientAuthority({
        state,
        controller,
        logger: options.logger,
        sandboxDriverId: sandboxId,
        proxyDriverId: delivery.id,
        tokenServiceInstanceId: instanceId,
        deliveryDriverRef: drivers.credentialDeliveryRegistration?.ref,
        // A Driver configuration change does not withdraw a running revision's authority.
        matchesDriver: sameStagedDriverAcrossConfiguration,
        defaultWarningEvent: "git-source.delivery-recipient-warning",
      });
      delivery.bindSourceRevisionResolver(async (sourceRef, agentId, revisionId, signal) => {
        function refuseDelivery(reason: string, event?: DeliveryRecipientWarningEvent): never {
          authority.warn(sourceRef, agentId, revisionId, reason, event);
          throw new OpenShellCredentialDeliveryRefusedError();
        }
        signal.throwIfAborted();
        if (
          controller.selectedDriver("credential_proxy") !== delivery ||
          controller.selectedDriver("token_service") !== owner
        ) {
          refuseDelivery("delivery_owner_changed");
        }
        const { withdrawalKeys, warningEvent, resolved, hasRepositoryWithdrawal } =
          await authority.read(sourceRef, agentId, revisionId);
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
          if (!recipient || hasRepositoryWithdrawal) {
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
                const locked = authority.resolve(
                  sourceRef,
                  revisionId,
                  {
                    agent: lockedAgent,
                    revision: lockedRevision,
                    source: lockedSource,
                    withdrawals: lockedWithdrawals,
                  },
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
                  authority.hasRepositoryWithdrawal(lockedRepositoryWithdrawals, withdrawalKeys) ||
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
            drivers.sandboxDriver,
          );
          if (!approved) {
            refuseDelivery("repository_policy_changed");
          }
        } else if (
          resolved.source.type === "oauth2-refresh-token" ||
          resolved.source.type === "gcp-workload-identity"
        ) {
          if (
            resolved.source.type === "oauth2-refresh-token" &&
            (resolved.source.consent.revocationRequestedBy !== undefined ||
              resolved.source.consent.revokedAt !== undefined)
          ) {
            refuseDelivery("oauth_consent_revoked", warningEvent);
          }
          if (
            (resolved.source.type === "gcp-workload-identity" ||
              resolved.source.consent.kind === "connection_template") &&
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
        if (!currentSandboxNetwork(resolved.revision)) {
          refuseDelivery("sandbox_network_changed", warningEvent);
        }
        // A static credential or access token push checks only the pushed Source: a recipient's lost grant on
        // another Source is that Source's withdrawal, not a reason to stop its peers' rotation.
        const authorizedBindings =
          resolved.source.type === "github-app-installation"
            ? activeBindings
            : activeBindings.filter(({ sourceRef: bound }) => bound.id === sourceRef.id);
        if (!(await authority.authorize(resolved.agent.servicePrincipalId, authorizedBindings))) {
          refuseDelivery("iam_authorization_denied", warningEvent);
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
          owner.maintainAccessTokenSources.bind(owner),
          "access-token",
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
  kind: "git-source" | "access-token",
  stop: AbortSignal,
  logger: OccLogger | undefined,
): Promise<void> {
  const batchSize = 4;
  const renewalFailed =
    kind === "git-source" ? "GIT_SOURCE_RENEWAL_FAILED" : "ACCESS_TOKEN_RENEWAL_FAILED";
  const scanFailed = kind === "git-source" ? "GIT_SOURCE_SCAN_FAILED" : "ACCESS_TOKEN_SCAN_FAILED";
  let cursor: string | undefined;
  while (!stop.aborted) {
    try {
      const result = await maintain(batchSize, cursor);
      for (const failure of result.failures) {
        if (logger) {
          emitOccLogEvent(logger, {
            event: `${kind}.maintenance-failed`,
            code: failure.delivery ? "CREDENTIAL_DELIVERY_FAILED" : renewalFailed,
            namespaceId: failure.namespaceId,
            credentialSourceId: failure.id,
          });
        }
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
