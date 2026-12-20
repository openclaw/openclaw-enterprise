import type {
  Agent,
  AgentConfiguration,
  AgentRead,
  AgentRevision,
  AgentRevisionMetadata,
  AgentRevisionRead,
  AgentRevisionSummaryPage,
  CredentialSourceReference,
  DriverRegistrationRef,
  FirstDeploymentReceipt,
} from "@openclaw-enterprise/contracts";
import type {
  ControllerWork,
  ControllerWorkAttempt,
  ControllerWorkLookup,
} from "../controller-work.ts";
import type { RepositoryRevisionOwner } from "./repository-sessions.ts";

export interface PlatformAgentState {
  /** Last published detach. Its empty selection cannot identify a pending activation retry. */
  readonly publishedDetach?: string;
  /** A stopped predecessor can retain the active pointer until a replacement publishes. */
  readonly auditedStop?: string;
  readonly withdrawn: readonly string[];
}
export interface AgentReadRepository {
  platformState(namespaceId: string, agentId: string): Promise<PlatformAgentState>;
  findPredecessorReplacement(
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<PredecessorReplacement> | undefined>;
  findAgentForBrowsing(
    namespaceId: string,
    agentId: string,
  ): Promise<Readonly<AgentRead> | undefined>;
  listAgentsForBrowsing(namespaceId: string): Promise<readonly Readonly<AgentRead>[]>;
  findAgent(namespaceId: string, agentId: string): Promise<Readonly<Agent> | undefined>;
  /** Retained exact identity after operational Agent teardown, when supported by State. */
  hasDeletedAgent?(namespaceId: string, agentId: string): Promise<boolean>;
  listAgents(namespaceId: string): Promise<readonly Readonly<Agent>[]>;
  /**
   * Whether an Agent in the Namespace has exactly this name: the names the unique name
   * constraint covers, Agents being deleted included. Reads no Agent settings.
   */
  hasAgentNamed(namespaceId: string, name: string): Promise<boolean>;
  /**
   * The identity of every Agent in every live Namespace, in one read that decodes no saved
   * settings, for callers that resolve an opaque Agent address before authorizing it.
   */
  listAgentReferences(): Promise<readonly Readonly<Pick<Agent, "id" | "namespaceId">>[]>;
}

/** One Agent lifecycle fact, superseded when a different predecessor is replaced. */
export interface PredecessorReplacement {
  readonly predecessorRevisionId: string;
  readonly candidateRevisionId: string;
  readonly phase: "pre-stop" | "stopping";
  readonly startedAt: string;
  readonly stoppingAt?: string;
}

/** Review data is not part of the execution input passed to Drivers. */
export interface RevisionReviewSnapshot {
  readonly authoredConfiguration: AgentConfiguration;
  readonly sourceNames: Readonly<Record<string, string>>;
}

export interface AgentRevisionReadRepository {
  findFirstDeploymentReceipt(
    namespaceId: string,
    agentId: string,
    digest: string,
  ): Promise<Readonly<FirstDeploymentReceipt> | undefined>;
  findRevisionForBrowsing(
    namespaceId: string,
    agentId: string,
    revisionId: string,
  ): Promise<Readonly<AgentRevisionRead> | undefined>;
  findRevisionReview(
    namespaceId: string,
    agentId: string,
    revisionId: string,
  ): Promise<RevisionReviewSnapshot | undefined>;
  listRevisionsForBrowsing(
    namespaceId: string,
    agentId: string,
  ): Promise<readonly Readonly<AgentRevisionRead>[]>;
  findRevision(
    namespaceId: string,
    agentId: string,
    revisionId: string,
  ): Promise<Readonly<AgentRevision> | undefined>;
  /** Runtime revisions in order. Excludes retired snapshots and rejects unreadable current ones. */
  listRevisions(namespaceId: string, agentId: string): Promise<readonly Readonly<AgentRevision>[]>;
  /** Check admitted delivery, even after an operator changes the selected launcher. */
  staticReplacementTargets(
    source: CredentialSourceReference,
    includeProxy: boolean,
  ): Promise<
    readonly {
      readonly agentId: string;
      readonly revisionId: string;
      readonly computeId: string;
      readonly inUse: boolean;
    }[]
  >;
  /** Whether a retained revision requires a different Credential Proxy. */
  hasConflictingCredentialProxyRevision(
    selection: Pick<DriverRegistrationRef, "id" | "implementation"> | undefined,
    source?: CredentialSourceReference,
  ): Promise<boolean>;
  /**
   * All history by default. Runtime callers can exclude retired snapshots.
   */
  listRevisionMetadata(
    namespaceId: string,
    agentId: string,
    options?: { readonly runtimeOnly?: boolean },
  ): Promise<readonly Readonly<AgentRevisionMetadata>[]>;
  /**
   * One page of the Agent's revision summaries, newest first: at most `limit` revisions numbered
   * below `before` (from the newest when omitted). It decodes no saved settings, so a list route
   * costs about the same whatever the admitted snapshots weigh (finding 1323).
   */
  pageRevisionSummaries(
    namespaceId: string,
    agentId: string,
    page: { readonly before?: number; readonly limit: number; readonly runtimeOnly?: boolean },
  ): Promise<Readonly<AgentRevisionSummaryPage>>;
}

export interface AgentDeploymentWorkReader {
  findWork(idempotencyKey: string): Promise<Readonly<ControllerWork> | undefined>;
  findWorkByKeys(idempotencyKeys: readonly string[]): Promise<ControllerWorkLookup>;
  findWorkAttempt(idempotencyKey: string): Promise<Readonly<ControllerWorkAttempt> | undefined>;
  /** Whether this revision completed maintenance requiring fresh repository execution. */
  hasRepositoryExecutionRedeployRequired(owner: RepositoryRevisionOwner): Promise<boolean>;
}
