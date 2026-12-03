import { isDeepStrictEqual } from "node:util";
import {
  credentialSourceMatchesSnapshot,
  isNativeStagedRepositoryRevision,
  revisionCredentialSourceSnapshot,
  type Agent,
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
    const { namespaceId } = sourceRef;
    const selected = () =>
      controller.selectedDriver("credential_proxy_delivery") === delivery && ownerSelected();
    const withdrawalKeys = [
      repositoryRemovalWorkKey(revisionId),
      repositoryRetirementWorkKey(revisionId),
      repositoryCleanupWorkKey(revisionId, "expiry"),
    ] as const;

    // Use the same checks when rereading under the withdrawal locks. A stopped
    // Agent may still need withdrawal, but must never receive a renewed token.
    async function readRecipient(
      view: PlatformReadView,
      agent: Readonly<Agent> | undefined,
      purpose: "delivery" | "withdrawal",
    ) {
      if (
        agent?.status !== "active" ||
        (purpose === "delivery" && agent.desiredRuntimeState !== "running") ||
        agent.activeRevisionId !== revisionId
      ) {
        return "revision_or_source_invalid";
      }
      const revision = await view.revisions.findRevision(namespaceId, agentId, revisionId);
      const deployment = revision?.credentialDeployment;
      if (
        !revision ||
        revision.servicePrincipalId !== agent.servicePrincipalId ||
        revision.executionAdmission.version !== 8 ||
        revision.executionAdmission.mode !== "standalone" ||
        revision.sandboxDriverId !== delivery.id ||
        deployment?.proxyDriverId !== delivery.id ||
        !isDeepStrictEqual(deployment.driver, drivers.credentialDeliveryRegistration?.ref) ||
        deployment.bindings.some(({ sourceRef: bound }) => bound.namespaceId !== namespaceId) ||
        !isNativeStagedRepositoryRevision(revision)
      ) {
        return "revision_or_source_invalid";
      }
      const source = await view.credentialSources.findCredentialSource(namespaceId, sourceRef.id);
      if (
        source?.ownerCapability !== "token_service" ||
        source.type !== "github-app-installation" ||
        source.state !== "ready" ||
        source.tokenServiceInstanceId !== instanceId ||
        !credentialSourceMatchesSnapshot(
          source,
          revisionCredentialSourceSnapshot(revision, sourceRef.id),
        )
      ) {
        return "revision_or_source_invalid";
      }
      const withdrawals = await view.credentialSources.listCredentialWithdrawals(
        namespaceId,
        revisionId,
      );
      const withdrawn = new Set(withdrawals.map(({ credentialSourceId }) => credentialSourceId));
      const activeBindings = deployment.bindings.filter(
        ({ sourceRef: bound }) => !withdrawn.has(bound.id),
      );
      const recipient = activeBindings.find(
        ({ sourceRef: bound, consumer }) =>
          consumer.kind === "repository" && bound.id === sourceRef.id,
      );
      const pending = await view.operations.findWorkByKeys(withdrawalKeys);
      if (!recipient || withdrawalKeys.some((key) => pending.get(key) !== undefined)) {
        return "repository_withdrawal_pending";
      }
      const authorized = repositoryAccessAuthorizesStagedRevision(
        agent.repositoryAccess,
        revision,
        source,
        (input) => resolveOpenShellRepositoryBinding(drivers.repositoryRegistry, input),
      );
      return { agent, revision, source, deployment, activeBindings, recipient, authorized };
    }

    // A narrowed draft can leave an old recipient attached. Queue its removal
    // so authorized peers can resume renewal once the Worker detaches it.
    async function queueWithdrawal(unit: PlatformUnitOfWork) {
      signal.throwIfAborted();
      const namespace = await unit.namespaces.lockNamespace(namespaceId);
      if (namespace?.status !== "ready") {
        return;
      }
      const agent = await unit.agents.lockAgent(namespaceId, agentId);
      const current = await readRecipient(unit, agent, "withdrawal");
      if (
        typeof current === "string" ||
        current.authorized ||
        current.revision.repositoryCredentials?.standingApprovalId !== undefined ||
        !selected()
      ) {
        return;
      }
      signal.throwIfAborted();
      await unit.repositorySessions.withdrawFinite(
        { namespaceId, agentId, revisionId },
        new Date().toISOString(),
      );
    }

    signal.throwIfAborted();
    if (!selected()) {
      refuseDelivery("delivery_owner_changed");
    }
    // A native Provider update already holds the Namespace and Source locks.
    // Read and queue any withdrawal in that transaction.
    const load = async (view: PlatformReadView) =>
      readRecipient(view, await view.agents.findAgent(namespaceId, agentId), "delivery");
    const resolved = transaction ? await load(transaction) : await state.read(load);
    if (typeof resolved === "string") {
      refuseDelivery(resolved);
    }
    if (!resolved.authorized) {
      if (transaction) {
        await queueWithdrawal(transaction);
      } else {
        await state.transact(queueWithdrawal, { readCommitted: true });
      }
      refuseDelivery("repository_access_revoked");
    }
    const { activeBindings, recipient, deployment } = resolved;
    // Match the Worker's current admission, including the per-repository access
    // ceiling and publication routes. A shared token's aggregate scope can stay
    // identical when just one repository loses write or publication access.
    const { repositoryCredentials, sandboxPolicy } = resolved.revision;
    const approved = admitOpenShellRepositoryCredentials(drivers.repositoryRegistry, {
      namespaceId: sourceRef.namespaceId,
      source: resolved.source,
      bindings: repositoryCredentials?.bindings ?? [],
      grants: sandboxPolicy?.repositoryNetworkPolicy?.grants ?? [],
      ceiling: drivers.installation.repositoryNetworkPolicyCeiling ?? [],
    });
    if (
      !stagedRepositoryRequestsApproved(
        deployment,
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
