import { isDeepStrictEqual } from "node:util";
import {
  credentialSourceMatchesSnapshot,
  isNativeStagedRepositoryRevision,
  revisionCredentialSourceSnapshot,
  type Agent,
  type AgentRevision,
  type StoredCredentialSource,
} from "@openclaw-enterprise/contracts";
import {
  repositoryAccessAuthorizesStagedRevision,
  repositoryCleanupWorkKey,
  repositoryRemovalWorkKey,
  repositoryRetirementWorkKey,
  type OpenClawController,
  type PlatformStateStore,
  type PlatformUnitOfWork,
  type PlatformReadView,
} from "@openclaw-enterprise/occ";
import type {
  OpenShellCredentialProxyDriver,
  OpenShellRevisionResolver,
} from "../drivers/credential-proxy/openshell.ts";
import { OpenShellCredentialDeliveryRefusedError } from "../drivers/credential-proxy/openshell-pushed-provider.ts";
import { emitOccLogEvent, type OccLogger } from "../logging.ts";
import type { InstallationRuntimeDrivers } from "./installation-config.ts";
import {
  admitOpenShellRepositoryCredentials,
  resolveOpenShellRepositoryBinding,
  stagedRepositoryRequestsApproved,
} from "./openshell-credential-admission.ts";

/** Recheck every attached Git recipient against the current Agent, grant, withdrawal and IAM. */
export function openShellRevisionResolver({
  controller,
  drivers,
  delivery,
  instanceId,
  ownerSelected,
  state,
  transaction,
  logger,
}: {
  readonly controller: OpenClawController;
  readonly drivers: InstallationRuntimeDrivers;
  readonly delivery: OpenShellCredentialProxyDriver;
  readonly instanceId: string;
  readonly ownerSelected: () => boolean;
  readonly state: PlatformStateStore;
  readonly transaction?: PlatformUnitOfWork;
  readonly logger: OccLogger | undefined;
}): OpenShellRevisionResolver {
  return async (sourceRef, agentId, revisionId, signal) => {
    function refuseDelivery(reason: string): never {
      if (logger !== undefined) {
        emitOccLogEvent(logger, {
          event: "git-source.delivery-recipient-warning",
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
    if (controller.selectedDriver("credential_proxy_delivery") !== delivery || !ownerSelected()) {
      refuseDelivery("delivery_owner_changed");
    }
    const withdrawalKeys = [
      repositoryRemovalWorkKey(revisionId),
      repositoryRetirementWorkKey(revisionId),
      repositoryCleanupWorkKey(revisionId, "expiry"),
    ] as const;
    const deliveryId = delivery.id;
    const deliveryDriverRef = drivers.credentialDeliveryRegistration?.ref;
    const resolveBinding = (input: Parameters<typeof resolveOpenShellRepositoryBinding>[1]) =>
      resolveOpenShellRepositoryBinding(drivers.repositoryRegistry, input);
    function activeStagedRepositoryBindings(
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
        !isDeepStrictEqual(candidateDeployment.driver, deliveryDriverRef) ||
        candidateDeployment.bindings.some(
          ({ sourceRef: bound }) => bound.namespaceId !== sourceRef.namespaceId,
        ) ||
        candidateSource?.ownerCapability !== "token_service" ||
        candidateSource.type !== "github-app-installation" ||
        candidateSource.state !== "ready" ||
        candidateSource.tokenServiceInstanceId !== instanceId ||
        !credentialSourceMatchesSnapshot(
          candidateSource,
          revisionCredentialSourceSnapshot(candidateRevision, sourceRef.id),
        ) ||
        !isNativeStagedRepositoryRevision(candidateRevision)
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
    // A direct Provider update already holds the Namespace and Source locks.
    // Use that same transaction so a denied recipient can queue withdrawal.
    const load = async (view: PlatformReadView) => ({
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
    });
    const { agent, revision, withdrawals, source, repositoryWithdrawals } = transaction
      ? await load(transaction)
      : await state.read(load);
    const resolved = activeStagedRepositoryBindings(agent, revision, source, withdrawals, true);
    if (!resolved) {
      refuseDelivery("revision_or_source_invalid");
    }
    const { activeBindings } = resolved;
    const recipient = activeBindings.find(
      ({ sourceRef: bound, consumer }) =>
        consumer.kind === "repository" && bound.id === sourceRef.id,
    );
    if (!recipient || withdrawalKeys.some((key) => repositoryWithdrawals.get(key) !== undefined)) {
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
      const queueWithdrawal = async (unit: PlatformUnitOfWork) => {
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
        const lockedRepositoryWithdrawals = await unit.operations.findWorkByKeys(withdrawalKeys);
        const locked = activeStagedRepositoryBindings(
          lockedAgent,
          lockedRevision,
          lockedSource,
          lockedWithdrawals,
          false,
        );
        if (
          !locked ||
          locked.revision.repositoryCredentials?.standingApprovalId !== undefined ||
          !locked.activeBindings.some(
            ({ sourceRef: bound, consumer }) =>
              consumer.kind === "repository" && bound.id === sourceRef.id,
          ) ||
          withdrawalKeys.some((key) => lockedRepositoryWithdrawals.get(key) !== undefined) ||
          controller.selectedDriver("credential_proxy_delivery") !== delivery ||
          !ownerSelected() ||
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
      };
      if (transaction) {
        await queueWithdrawal(transaction);
      } else {
        await state.transact(queueWithdrawal, { readCommitted: true });
      }
      refuseDelivery("repository_access_revoked");
    }
    // Match the Worker's current admission, including the per-repository access
    // ceiling and publication routes. A shared token's aggregate scope can stay
    // identical when just one repository loses write or publication access.
    const { credentialDeployment, repositoryCredentials, sandboxPolicy } = resolved.revision;
    const approved = admitOpenShellRepositoryCredentials(drivers.repositoryRegistry, {
      namespaceId: sourceRef.namespaceId,
      source: resolved.source,
      bindings: repositoryCredentials?.bindings ?? [],
      grants: sandboxPolicy?.repositoryNetworkPolicy?.grants ?? [],
      ceiling: drivers.installation.repositoryNetworkPolicyCeiling ?? [],
    });
    if (
      !credentialDeployment ||
      !stagedRepositoryRequestsApproved(
        credentialDeployment,
        recipient.bindingRef,
        approved?.credentialRequests,
      )
    ) {
      refuseDelivery("repository_policy_changed");
    }
    const iam = controller.selectedDriver("iam");
    for (const { sourceRef: bound } of activeBindings) {
      const decision = await iam.authorize({
        principalId: resolved.agent.servicePrincipalId,
        action: "operate",
        resource: bound,
      });
      if (decision.driverId !== iam.id || !decision.allowed) {
        refuseDelivery("iam_authorization_denied");
      }
    }
    signal.throwIfAborted();
    return {
      revision: resolved.revision,
      activeBindingRefs: new Set(activeBindings.map(({ bindingRef }) => bindingRef)),
    };
  };
}
