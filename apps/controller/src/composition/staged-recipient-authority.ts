import {
  credentialSourceMatchesSnapshot,
  revisionCredentialSourceSnapshot,
  type Agent,
  type AgentRevision,
  type CredentialSourceReference,
  type Namespace,
  type StoredCredentialSource,
} from "@openclaw-enterprise/contracts";
import {
  repositoryCleanupWorkKey,
  repositoryRemovalWorkKey,
  repositoryRetirementWorkKey,
  type OpenClawController,
  type PlatformStateStore,
} from "@openclaw-enterprise/occ";

import { emitOccLogEvent, type OccLogger } from "../logging.ts";

export type DeliveryRecipientWarningEvent =
  "git-source.delivery-recipient-warning" | "credential-source.delivery-recipient-warning";

type RevisionCredentialDeployment = NonNullable<AgentRevision["credentialDeployment"]>;
type DeliveryDriverRef = RevisionCredentialDeployment["driver"];
type WorkLookup = { readonly get: (key: string) => unknown };
type TokenServiceCredentialSource = Extract<
  StoredCredentialSource,
  { readonly ownerCapability: "token_service" }
>;

interface CandidateState {
  readonly namespace?: Readonly<Namespace> | undefined;
  readonly agent: Readonly<Agent> | undefined;
  readonly revision: Readonly<AgentRevision> | undefined;
  readonly withdrawals: readonly Readonly<{ readonly credentialSourceId: string }>[];
  readonly source: Readonly<StoredCredentialSource> | undefined;
}

export interface ResolvedStagedRecipient {
  readonly agent: Readonly<Agent>;
  readonly revision: Readonly<AgentRevision>;
  readonly deployment: Readonly<RevisionCredentialDeployment>;
  readonly source: Readonly<TokenServiceCredentialSource>;
  readonly activeBindings: readonly RevisionCredentialDeployment["bindings"][number][];
}

export interface StagedRecipientReadResult {
  readonly snapshot: CandidateState & { readonly repositoryWithdrawals: WorkLookup };
  readonly withdrawalKeys: readonly [string, string, string];
  readonly warningEvent: DeliveryRecipientWarningEvent;
  readonly hasRepositoryWithdrawal: boolean;
  readonly resolved: ResolvedStagedRecipient | undefined;
}

export interface StagedRecipientAuthority {
  warn(
    sourceRef: CredentialSourceReference,
    agentId: string,
    revisionId: string,
    reason: string,
    event?: DeliveryRecipientWarningEvent,
  ): void;
  read(
    sourceRef: CredentialSourceReference,
    agentId: string,
    revisionId: string,
  ): Promise<StagedRecipientReadResult>;
  resolve(
    sourceRef: CredentialSourceReference,
    revisionId: string,
    candidate: CandidateState,
    requireRunning: boolean,
  ): ResolvedStagedRecipient | undefined;
  hasRepositoryWithdrawal(work: WorkLookup, keys: readonly string[]): boolean;
  authorize(
    servicePrincipalId: string,
    bindings: readonly Readonly<{ readonly sourceRef: CredentialSourceReference }>[],
  ): Promise<boolean>;
}

export interface StagedRecipientAuthorityConfig {
  readonly state: PlatformStateStore;
  readonly controller: OpenClawController;
  readonly logger: OccLogger | undefined;
  readonly sandboxDriverId: string;
  readonly proxyDriverId: string;
  readonly tokenServiceInstanceId: string;
  readonly deliveryDriverRef: Readonly<DeliveryDriverRef> | undefined;
  readonly matchesDriver: (
    deploymentDriver: Readonly<DeliveryDriverRef>,
    selectedDriver: Readonly<DeliveryDriverRef> | undefined,
  ) => boolean;
  readonly defaultWarningEvent: DeliveryRecipientWarningEvent;
  readonly requireReadyNamespace?: boolean;
}

export function createStagedRecipientAuthority(
  config: StagedRecipientAuthorityConfig,
): StagedRecipientAuthority {
  const {
    state,
    controller,
    logger,
    sandboxDriverId,
    proxyDriverId,
    tokenServiceInstanceId,
    deliveryDriverRef,
    matchesDriver,
    defaultWarningEvent,
    requireReadyNamespace = false,
  } = config;

  function warn(
    sourceRef: CredentialSourceReference,
    agentId: string,
    revisionId: string,
    reason: string,
    event: DeliveryRecipientWarningEvent = defaultWarningEvent,
  ): void {
    if (logger === undefined) {
      return;
    }
    emitOccLogEvent(logger, {
      event,
      code: "CREDENTIAL_DELIVERY_REFUSED",
      namespaceId: sourceRef.namespaceId,
      credentialSourceId: sourceRef.id,
      agentId,
      revisionId,
      reason,
    });
  }

  function resolve(
    sourceRef: CredentialSourceReference,
    revisionId: string,
    { namespace, agent, revision, source, withdrawals }: CandidateState,
    requireRunning: boolean,
  ) {
    const deployment = revision?.credentialDeployment;
    if (
      (requireReadyNamespace && namespace?.status !== "ready") ||
      agent?.status !== "active" ||
      (requireRunning && agent.desiredRuntimeState !== "running") ||
      agent.activeRevisionId !== revisionId ||
      revision?.servicePrincipalId !== agent.servicePrincipalId ||
      revision.executionAdmission.version !== 8 ||
      revision.executionAdmission.mode !== "standalone" ||
      revision.sandboxDriverId !== sandboxDriverId ||
      deployment?.proxyDriverId !== proxyDriverId ||
      !matchesDriver(deployment.driver, deliveryDriverRef) ||
      deployment.bindings.some(
        ({ sourceRef: bound }) => bound.namespaceId !== sourceRef.namespaceId,
      ) ||
      source?.ownerCapability !== "token_service" ||
      source.state !== "ready" ||
      source.tokenServiceInstanceId !== tokenServiceInstanceId ||
      !credentialSourceMatchesSnapshot(
        source,
        revisionCredentialSourceSnapshot(revision, sourceRef.id),
      )
    ) {
      return undefined;
    }
    const withdrawn = new Set(withdrawals.map(({ credentialSourceId }) => credentialSourceId));
    return {
      agent,
      revision,
      deployment,
      source,
      activeBindings: deployment.bindings.filter(
        ({ sourceRef: bound }) => !withdrawn.has(bound.id),
      ),
    };
  }

  function hasRepositoryWithdrawal(work: WorkLookup, keys: readonly string[]): boolean {
    return keys.some((key) => work.get(key) !== undefined);
  }

  async function read(sourceRef: CredentialSourceReference, agentId: string, revisionId: string) {
    const withdrawalKeys = [
      repositoryRemovalWorkKey(revisionId),
      repositoryRetirementWorkKey(revisionId),
      repositoryCleanupWorkKey(revisionId, "expiry"),
    ] as const;
    const snapshot = await state.read(async (view) => ({
      namespace: requireReadyNamespace
        ? await view.namespaces.findNamespace(sourceRef.namespaceId)
        : undefined,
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
    const warningEvent: DeliveryRecipientWarningEvent =
      snapshot.source?.ownerCapability !== "token_service"
        ? defaultWarningEvent
        : snapshot.source.type === "github-app-installation"
          ? "git-source.delivery-recipient-warning"
          : "credential-source.delivery-recipient-warning";
    return {
      snapshot,
      withdrawalKeys,
      warningEvent,
      hasRepositoryWithdrawal: hasRepositoryWithdrawal(
        snapshot.repositoryWithdrawals,
        withdrawalKeys,
      ),
      resolved: resolve(sourceRef, revisionId, snapshot, true),
    };
  }

  async function authorize(
    servicePrincipalId: string,
    bindings: readonly Readonly<{ readonly sourceRef: CredentialSourceReference }>[],
  ): Promise<boolean> {
    const iam = controller.selectedDriver("iam");
    for (const { sourceRef: bound } of bindings) {
      const decision = await iam.authorize({
        principalId: servicePrincipalId,
        action: "operate",
        resource: bound,
      });
      if (decision.driverId !== iam.id || !decision.allowed) {
        return false;
      }
    }
    return true;
  }

  return { warn, read, resolve, hasRepositoryWithdrawal, authorize };
}
