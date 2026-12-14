import type { RepositoryGitCustody } from "../../../../composition/repository-credentials/custody-selection.ts";
import type {
  AgentRevision,
  PreparedGitHubUseRequest,
  PreparedGitHubPullResult,
  PreparedGitHubPullScope,
  PreparedGitHubPullProjection,
  PreparedGitHubUseResponse,
  RepositoryRevisionState,
} from "@openclaw-enterprise/contracts";
import type { ReceiptAuditObserver, PostgresClient, PostgresPool } from "@openclaw-enterprise/occ";
import type { OperationReceipt } from "../../access/backend-contracts.ts";
import { draftOperationId, validateDraftProjection } from "./prepared-draft-pull.ts";
import { isDeepStrictEqual } from "node:util";
import { PreparedGitHubPostgres, preparedAttemptSettled } from "./prepared-postgres.ts";
import type { GitHubPreparationAdmission } from "./prepared-contracts.ts";

const pulls = "occ.prepared_repository_draft_pulls";
type PullRow = {
  settled_at?: Date;
  scope: PreparedGitHubPullScope & { repositoryId: string };
  admission_id: string;
  operation_id: string;
  receipt_id: string;
  request_digest_sha256: string;
  outcome: "outcome_unknown" | "created" | "not-submitted";
  projection: PreparedGitHubPullProjection;
};
function pullReceipt(row: PullRow, conflict = false): OperationReceipt {
  const { operation_id: operationId, receipt_id: receiptId, outcome } = row;
  if (conflict) {
    return { kind: "recorded", status: 409, body: { error: "operation_conflict" } };
  }
  if (outcome !== "created") {
    return { kind: "recorded", status: 409, body: { operationId, receiptId, error: outcome } };
  }
  const result = validateDraftProjection(row.projection, row.scope);
  return { kind: "recorded", status: 201, body: { operationId, receiptId, ...result } };
}

const brokerAdoption = "prepared_repository_git";
const protectedGitAdoption = "credential_proxy_repository_git";
const selectedGitAdoption = "credential_proxy_github_repository";
const installationGitAdoption = "credential_proxy_github_installation";

// The broker owns only its recorded admission, session and generation; the receipt remains after disposal.
const repositoryGitBrokerOwnerPredicate = `EXISTS (
  SELECT FROM occ.repository_session_attempts s JOIN occ.repository_broker_receipts b USING (admission_id)
  WHERE s.broker_protocol IN (1,3) AND s.session_id=b.session_id
    AND (s.admission_id,s.revision_id,b.session_id,b.generation::text) =
      (f.source#>>'{session,admissionId}',f.source#>>'{session,revisionId}',
       f.source#>>'{session,sessionId}',f.source#>>'{session,brokerGeneration}')
)`;

const families = "occ.prepared_github_families";
const attempts = "occ.prepared_github_attempts";
const lockRepositoryGitIssuance = `SELECT FROM occ.agents WHERE (namespace_id,id) =
  ($1::jsonb #>> '{session,namespaceId}', $1::jsonb #>> '{session,agentId}') FOR SHARE`;

export interface PreparedRepositorySession {
  readonly standingApprovalId?: string;
  readonly standingApprovalGeneration?: number;
  readonly standingApprovalScopeFingerprint?: string;
  readonly installationId: string;
  readonly agentId: string;
  readonly namespaceId: string;
  readonly revisionId: string;
  readonly admissionId: string;
  readonly sessionId: string;
  readonly driver: RepositoryRevisionState["driver"];
  readonly binding: RepositoryRevisionState["bindings"][number];
}

/** The broker session requires its active generation and an unexpired receipt.
 * Outstanding obligations from earlier senders still fence replacement. */
function sessionQuery(): string {
  return `SELECT jsonb_build_object(
  'namespaceId',s.namespace_id, 'agentId',s.agent_id, 'revisionId',s.live_revision_id,
  'installationId',i.id, 'admissionId',s.admission_id, 'sessionId',s.session_id,
  'brokerGeneration',b.generation, 'driver',s.cleanup_context->'driver', 'binding',s.cleanup_context->'binding',
  'grant',s.cleanup_context #> '{binding,grant}') ||
    CASE WHEN rev.admitted_spec->'repository_credentials' ? 'standingApprovalId' THEN jsonb_build_object(
      'standingApprovalId',rev.admitted_spec #> '{repository_credentials,standingApprovalId}',
      'standingApprovalGeneration',rev.admitted_spec #> '{repository_credentials,standingApprovalGeneration}',
      'standingApprovalScopeFingerprint',rev.admitted_spec #> '{repository_credentials,standingApprovalScopeFingerprint}')
      ELSE '{}'::jsonb END AS session,
  least(b.deadline_wall_ms, s.deadline_wall_ms) AS end_ms
  FROM occ.repository_session_attempts s
  JOIN occ.repository_broker_receipts b USING(admission_id)
  JOIN occ.agents g ON g.namespace_id=s.namespace_id AND g.id=s.agent_id AND g.active_revision_id=s.live_revision_id
  JOIN occ.agent_revisions rev ON rev.id=s.live_revision_id AND rev.namespace_id=s.namespace_id AND rev.agent_id=s.agent_id
  CROSS JOIN occ.installation i
  WHERE s.phase='open' AND s.live_revision_id=s.revision_id
  AND rev.admitted_spec->'execution_admission'='{"mode":"unprotected","version":2}'::jsonb
  AND s.broker_protocol=3 AND b.state='active' AND b.generation IS NOT NULL AND b.session_id=s.session_id
  AND clock_timestamp() < to_timestamp(least(b.deadline_wall_ms, s.deadline_wall_ms) / 1000.0)
  AND NOT EXISTS (
    SELECT FROM occ.repository_session_attempts old
    WHERE (old.namespace_id,old.agent_id)=(s.namespace_id,s.agent_id)
      AND old.admission_id<>s.admission_id AND old.phase<>'disposed'
      AND old.cleanup_context #>> '{binding,profile}' = 'github-installation')
  AND g.status='active' AND g.desired_runtime_state='running' AND g.execution_mode='dedicated'
  AND s.cleanup_context #>> '{binding,profile}' = 'git-write'
  AND occ.repository_access_contains_binding(g.repository_access,s.repository_ref,s.cleanup_context #>> '{binding,profile}')
  AND occ.repository_standing_approval_is_current(rev.admitted_spec->'repository_credentials',s.namespace_id,s.agent_id)
  AND NOT EXISTS (SELECT FROM occ.repository_standing_executions e WHERE e.revision_id=s.revision_id AND e.closed)
  AND (s.predecessor_admission_id IS NULL OR occ.repository_standing_execution_is_current(rev.admitted_spec->'repository_credentials',s.namespace_id,s.agent_id,s.revision_id))
  AND NOT EXISTS (
    SELECT FROM occ.prepared_github_families prior JOIN occ.prepared_github_attempts attempt ON attempt.source_id=prior.source_id
    WHERE prior.source#>>'{session,namespaceId}'=s.namespace_id AND prior.source#>>'{session,agentId}'=s.agent_id
      AND prior.source#>>'{session,admissionId}'<>s.admission_id
      AND NOT ${preparedAttemptSettled("attempt")}
      AND (prior.source->>'adoption' IN ('${installationGitAdoption}','${selectedGitAdoption}')
        OR (prior.source->>'adoption' IN ('${brokerAdoption}','${protectedGitAdoption}')
          AND rev.admitted_spec->'repository_credentials' ? 'standingApprovalId'
          AND prior.source#>>'{session,revisionId}'=s.revision_id)))
  AND rev.admitted_spec #> '{repository_credentials,driver}'=s.cleanup_context->'driver'
  AND rev.admitted_spec #> '{repository_credentials,bindings}' @> jsonb_build_array(s.cleanup_context->'binding')`;
}

const active = (sessions: string) =>
  `EXISTS (SELECT FROM (${sessions}) l WHERE l.session = f.source->'session')`;

/**
 * Match standing removal's lock order. The session ID locates the Namespace;
 * it is not authority. Keep the Namespace, Agent and exact approval locked while taking
 * the session and receipt locks, then read the decision at a fresh READ COMMITTED snapshot.
 * In particular, never put the approval-locking predicate in the query that locks the Agent:
 * PostgreSQL can evaluate that predicate before locking the outer row.
 */
async function lockLiveSession(c: PostgresClient, id: string): Promise<LockedSession | undefined> {
  const { rows } = await c.query(
    `SELECT s.namespace_id, s.agent_id, s.live_revision_id, s.admission_id
     FROM occ.repository_session_attempts s JOIN occ.namespaces n ON n.id=s.namespace_id
     WHERE s.session_id=$1 AND s.phase='open' AND n.status='ready' AND n.deleted_at IS NULL
     FOR SHARE OF n`,
    [id],
  );
  if (rows.length !== 1) {
    return;
  }
  const { namespace_id, agent_id, live_revision_id, admission_id } = rows[0] as {
    namespace_id: string;
    agent_id: string;
    live_revision_id: string;
    admission_id: string;
  };
  const target = [namespace_id, agent_id, live_revision_id];
  const agent = await c.query(
    `SELECT FROM occ.agents WHERE (namespace_id,id,active_revision_id)=($1,$2,$3)
     AND status='active' AND desired_runtime_state='running' AND execution_mode='dedicated' FOR SHARE`,
    target,
  );
  if (!agent.rowCount) {
    return;
  }

  // The Agent lock also serializes closure or replacement of its standing execution.
  const locked = await c.query(
    `SELECT FROM occ.repository_session_attempts s
     JOIN occ.repository_broker_receipts b USING (admission_id)
     WHERE s.admission_id=$1 FOR SHARE OF s,b`,
    [admission_id],
  );
  if (!locked.rowCount) {
    return;
  }
  const current = await c.query(
    `${sessionQuery()} AND (s.namespace_id,s.agent_id,s.live_revision_id,s.admission_id)=($1,$2,$3,$4)
    AND s.session_id=$5`,
    [...target, admission_id, id],
  );
  return current.rows[0] as LockedSession | undefined;
}
type LockedSession = {
  session: PreparedRepositorySession;
  end_ms: string;
};

export interface PreparedRepositoryGitSource {
  readonly adoption: typeof brokerAdoption;
  readonly key: { source: { id: string } };
  readonly session: PreparedRepositorySession;
  readonly grant: GitHubPreparationAdmission["grant"] & {
    profile: "git-ref-write" | "git-ref-draft-pr";
    pushRef: string;
  };
  /** Part of the durable source identity. The native sender always enforces one draft per grant. */
  readonly draftPullLimit?: "none";
}
type Policy = (session: PreparedRepositorySession) => PreparedRepositoryGitSource | undefined;

/** A native revision's token state; `quarantined` is terminal for that revision. */
export type PreparedRepositoryGitMaterialState = "ready" | "pending" | "quarantined";

/** The durable broker identity for a native repository session. */
export type NativeRepositoryWithdrawalSession = Readonly<{
  admissionId: string;
  sessionId: string;
  generation: string;
}>;

/** A family of an earlier issuer authority that discovery retired without revoking. */
export interface PreparedRepositoryGitForeignRetirement {
  readonly namespaceId: string;
  readonly revisionId: string;
  readonly repositoryRef: string;
  readonly providerExpiresAt: string;
}

export class PreparedRepositoryGitStore extends PreparedGitHubPostgres {
  private readonly auditAuthorization: ReceiptAuditObserver | undefined;
  private readonly authority: string;
  private readonly policy: Policy;
  private readonly nativeBroker: boolean;

  constructor(
    pool: PostgresPool,
    key: Buffer,
    authority: string,
    policy: Policy,
    custody: RepositoryGitCustody,
    auditAuthorization?: ReceiptAuditObserver,
  ) {
    if (custody === undefined) {
      throw new Error("REPOSITORY_GIT_CUSTODY_REQUIRED");
    }
    const nativeBroker = custody.kind === "native-broker";
    super(pool, key, authority, {
      active: nativeBroker ? active(sessionQuery()) : "false",
      // Fence an issuance intent against a concurrently replaced active revision. After the
      // Agent lock is acquired, store() checks live authority at a new READ COMMITTED snapshot.
      lockIssuance: lockRepositoryGitIssuance,
      adoption: [brokerAdoption],
      owns: nativeBroker ? repositoryGitBrokerOwnerPredicate : "false",
    });
    this.nativeBroker = nativeBroker;
    this.auditAuthorization = auditAuthorization;
    this.authority = authority;
    this.policy = policy;
  }

  private observeAuthorization(audit: {
    scope: Parameters<ReceiptAuditObserver>[0];
    receipt: Parameters<ReceiptAuditObserver>[1];
  }): void {
    try {
      this.auditAuthorization?.(audit.scope, audit.receipt);
    } catch {
      /* Evidence cannot revoke a committed receipt. */
    }
  }

  /** Background discovery only. Admission and key lookup are not reachable from use().
   * `onForeignRetired` is told, after commit, of each family of an earlier issuer authority
   * (another GitHub API origin or CA) retired in this pass: its token cannot be revoked here. */
  async discover(
    onForeignRetired?: (retired: PreparedRepositoryGitForeignRetirement) => void,
  ): Promise<PreparedRepositoryGitSource[]> {
    if (!this.nativeBroker) {
      return [];
    }
    const sessions = sessionQuery();
    const ended = `NOT ${active(sessions)}`;
    const { sources, foreign } = await this.transaction(async (c) => {
      // Denial doesn't depend on this cleanup. Keep attempts, including unknown issuance, for recovery.
      // Queue an old issuer's obligation too, but never send its material to the new issuer.
      const { rows: retired } = await c.query(
        `WITH stopped AS (
        UPDATE ${families} f SET enabled=false
        WHERE enabled AND ${this.retiringFamily("$1", ended)}
        RETURNING source_id, source, admission->>'issuerAuthority' IS DISTINCT FROM $2 AS foreign),
        moved AS (UPDATE ${attempts} a SET custody='retire' FROM stopped s
        WHERE a.source_id=s.source_id AND custody='current' RETURNING a.source_id, a.provider_expires_at)
        SELECT s.source->'session' AS session, m.provider_expires_at
        FROM stopped s JOIN moved m USING (source_id) WHERE s.foreign`,
        [[brokerAdoption], this.authority],
      );
      const { rows } = await c.query(sessions);
      const discovered: PreparedRepositoryGitSource[] = [];
      for (const { session } of rows as { session: PreparedRepositorySession }[]) {
        const source = this.policy(session);
        if (source) {
          discovered.push(source);
        }
      }
      return {
        sources: discovered,
        foreign: retired as { session: PreparedRepositorySession; provider_expires_at: Date }[],
      };
    });
    for (const { session, provider_expires_at: expires } of foreign) {
      onForeignRetired?.({
        namespaceId: session.namespaceId,
        revisionId: session.revisionId,
        repositoryRef: session.binding.repositoryRef,
        providerExpiresAt: expires.toISOString(),
      });
    }
    return sources;
  }

  async claimGit(
    source: PreparedRepositoryGitSource,
    version: string,
  ): Promise<GitHubPreparationAdmission | undefined> {
    if (!this.nativeBroker) {
      return;
    }
    const sessions = sessionQuery();
    const live = active(sessions);
    const familyId = source.key.source.id;
    const admission: GitHubPreparationAdmission = {
      familyId,
      issuerAuthority: this.authority,
      generation: 1,
      ownerEpoch: 1,
      inputVersion: version,
      grant: source.grant,
    };
    return this.transaction(async (c) => {
      // Use a fresh snapshot after the Agent lock so a concurrent finite
      // removal also fences publication of a native family for its session.
      await c.query(lockRepositoryGitIssuance, [source]);
      await c.query(
        `INSERT INTO ${families}(source_id,source,issuer,admission)
        SELECT $1, $2::jsonb, '{"kind":"worker-mounted-github-app-key"}', $3::jsonb
        FROM (${sessions}) l WHERE l.session=$2::jsonb->'session'
        ON CONFLICT (source_id) DO NOTHING`,
        [familyId, source, admission],
      );
      // A rotated App key fences the old material. It never clears an uncertain preparation attempt.
      await c.query(
        `WITH rotated AS (
        UPDATE ${families} f SET admission = f.admission || jsonb_build_object(
          'inputVersion', $3::text, 'ownerEpoch', (f.admission->>'ownerEpoch')::integer+1),
          next_check_at=clock_timestamp()
        WHERE source_id=$1 AND enabled AND f.source=$2::jsonb AND admission->>'issuerAuthority'=$4
          AND f.admission->>'inputVersion' <> $3 AND ${live} RETURNING source_id)
        UPDATE ${attempts} a SET custody='retire' FROM rotated r
        WHERE a.source_id=r.source_id AND custody='current'`,
        [familyId, source, version, this.authority],
      );
      const { rows } = await c.query(
        `UPDATE ${families} f SET next_check_at=clock_timestamp() + interval '60 seconds'
        WHERE source_id=$1 AND enabled AND source=$2::jsonb AND admission->>'inputVersion'=$3 AND admission->>'issuerAuthority'=$4
        AND next_check_at <= clock_timestamp() AND ${live} RETURNING admission`,
        [familyId, source, version, this.authority],
      );
      return (rows[0] as { admission: GitHubPreparationAdmission } | undefined)?.admission;
    });
  }

  /**
   * Native broker only: whether every open repository session of a revision holds a committed
   * GitHub token. Background maintenance issues the first token only after the revision's active
   * pointer is published, and a family with a quarantined attempt is never prepared again, so a
   * deployment reads this before it reports success (finding 2415). Reads no material.
   * An unfinished (`issuing`) attempt stays `pending` even after the dispatch window: its run
   * measures its budget on the monotonic clock, so after a suspended worker host it can still
   * commit, and a false quarantine would fail a version about to get its token.
   */
  async revisionMaterial(revisionId: string): Promise<PreparedRepositoryGitMaterialState> {
    if (!this.nativeBroker) {
      throw new Error("Native broker unavailable.");
    }
    const { rows } = await this.transaction((c) =>
      c.query(
        `SELECT s.repository_ref AS ref,
        coalesce(bool_or(a.state='quarantined'), false) AS quarantined,
        coalesce(bool_or(f.enabled AND a.state='committed' AND a.custody='current'
          AND a.admission=f.admission AND a.usable_until > clock_timestamp()), false) AS ready
      FROM occ.repository_session_attempts s
      LEFT JOIN ${families} f ON f.source_id='repository-git:' || s.admission_id
        AND f.source->>'adoption'=$2
      LEFT JOIN ${attempts} a ON a.source_id=f.source_id
      WHERE s.revision_id=$1 AND s.live_revision_id=$1 AND s.phase='open' AND s.broker_protocol=3
      GROUP BY s.repository_ref`,
        [revisionId, brokerAdoption],
      ),
    );
    const sessions = rows as { ref: string; quarantined: boolean; ready: boolean }[];
    if (sessions.some(({ quarantined }) => quarantined)) {
      return "quarantined";
    }
    return sessions.length > 0 && sessions.every(({ ready }) => ready) ? "ready" : "pending";
  }

  /** Observe every original finite native family after the Worker proves the removal fence. */
  async observeNativeWithdrawal(
    revision: Readonly<Pick<AgentRevision, "id" | "namespaceId" | "agentId">>,
    sessions: readonly NativeRepositoryWithdrawalSession[],
  ): Promise<"disposed" | "pending" | "unsafe"> {
    if (!this.nativeBroker || sessions.length === 0) {
      return "unsafe";
    }
    const requested = new Map(sessions.map((session) => [session.admissionId, session]));
    if (requested.size !== sessions.length) {
      return "unsafe";
    }
    const { rows } = await this.transaction((c) =>
      c.query(
        `WITH scoped_attempts AS (
          SELECT * FROM occ.repository_session_attempts
          WHERE (namespace_id,agent_id,revision_id)=($1,$2,$3)
        )
       SELECT s.admission_id AS "admissionId", b.session_id AS "sessionId",
         b.generation::text AS generation,
         (f.source->>'adoption'=$4 AND f.admission->>'issuerAuthority'=$5
           AND nullif(f.source#>>'{grant,pushRef}','') LIKE 'refs/heads/_%'
           AND (
             (f.source#>>'{grant,profile}'='git-ref-write'
               AND f.source#>'{grant,pullRequestBase}' IS NULL)
             OR (f.source#>>'{grant,profile}'='git-ref-draft-pr'
               AND nullif(f.source#>>'{grant,pullRequestBase}','') IS NOT NULL
               AND f.source#>>'{grant,pushRef}' <> 'refs/heads/' || (f.source#>>'{grant,pullRequestBase}'))
           )
           AND f.source#>>'{grant,id}'=s.cleanup_context#>>'{binding,grant,grantId}'
           AND f.admission->'grant'=f.source->'grant'
           AND ${repositoryGitBrokerOwnerPredicate}
           AND (f.source#>>'{session,namespaceId}',f.source#>>'{session,agentId}',
                f.source#>>'{session,installationId}')=(s.namespace_id,s.agent_id,i.id)
           AND f.source #> '{session,driver}'=s.cleanup_context->'driver'
           AND f.source #> '{session,binding}'=s.cleanup_context->'binding'
           AND NOT EXISTS (SELECT FROM ${attempts} a WHERE a.source_id=f.source_id
             AND (a.admission->>'issuerAuthority' IS DISTINCT FROM $5
               OR a.admission->'grant' IS DISTINCT FROM f.admission->'grant'))
         ) IS TRUE AS "ownerMatches",
         NOT f.enabled AND NOT EXISTS (
           SELECT FROM ${attempts} a WHERE a.source_id=f.source_id
             AND NOT ${preparedAttemptSettled("a")}) AS settled,
         NOT EXISTS (
           SELECT FROM ${pulls} p
           LEFT JOIN occ.prepared_repository_git_uses u ON u.exchange_id=p.receipt_id
             AND u.admission_id=p.admission_id AND u.attempt_id=p.attempt_id
             AND u.material_version=p.material_version
             AND u.request_digest_sha256=p.request_digest_sha256
             AND u.send_start_by=p.send_start_by AND u.operation='create-draft-pull'
           WHERE p.admission_id=s.admission_id
             AND (
               f.source#>>'{grant,profile}' IS DISTINCT FROM 'git-ref-draft-pr'
               OR u.exchange_id IS NULL
               OR p.grant_id IS DISTINCT FROM f.source#>>'{grant,id}'
               OR p.scope->>'operationId' IS DISTINCT FROM p.operation_id::text
               OR p.scope->>'repository' IS DISTINCT FROM f.source#>>'{grant,repository}'
               OR p.scope->>'repositoryId' IS DISTINCT FROM f.source#>>'{grant,repositoryId}'
               OR ('refs/heads/' || (p.scope->>'head')) IS DISTINCT FROM f.source#>>'{grant,pushRef}'
               OR p.scope->>'base' IS DISTINCT FROM f.source#>>'{grant,pullRequestBase}'
               OR p.scope->>'apiOrigin' IS DISTINCT FROM split_part($5,'#',1)
               OR p.send_start_by IS NULL OR p.settled_at IS NULL
               OR p.outcome NOT IN ('created', 'not-submitted')
             )
         ) AND NOT EXISTS (
           SELECT FROM occ.prepared_repository_git_uses u
           LEFT JOIN ${pulls} p ON p.receipt_id=u.exchange_id
             AND p.admission_id=u.admission_id
           WHERE u.admission_id=s.admission_id AND u.operation='create-draft-pull'
             AND p.receipt_id IS NULL
         ) AS "draftSettled"
       FROM scoped_attempts s
       JOIN occ.repository_broker_receipts b USING(admission_id)
       JOIN ${families} f ON f.source_id='repository-git:' || s.admission_id
       CROSS JOIN occ.installation i
       WHERE (SELECT count(*) FROM scoped_attempts)=$6
         AND s.live_revision_id=$3 AND s.phase='disposed' AND s.broker_protocol=3
         AND b.state='disposed' AND b.session_id=s.session_id AND b.generation IS NOT NULL
         AND NOT EXISTS (
           SELECT FROM ${families} extra
           WHERE (extra.source#>>'{session,revisionId}'=$3
             OR extra.source#>>'{grant,isolationId}'=$3
             OR extra.source#>>'{session,admissionId}' IN (SELECT admission_id FROM scoped_attempts))
           AND NOT EXISTS (SELECT FROM scoped_attempts recorded
             WHERE extra.source_id='repository-git:' || recorded.admission_id)
         )`,
        [
          revision.namespaceId,
          revision.agentId,
          revision.id,
          brokerAdoption,
          this.authority,
          requested.size,
        ],
      ),
    );
    // Both native transports share the broker session and issuer token. Require their original
    // prepared grant and account for draft uses before retaining the runtime. The removal
    // fence prevents a later family or permit from filling a gap in this proof.
    const observed = rows as {
      admissionId: string;
      sessionId: string;
      generation: string;
      ownerMatches: boolean;
      settled: boolean;
      draftSettled: boolean;
    }[];
    if (
      observed.length !== requested.size ||
      observed.some((row) => {
        const session = requested.get(row.admissionId);
        return (
          row.ownerMatches !== true ||
          !session ||
          row.sessionId !== session.sessionId ||
          row.generation !== session.generation
        );
      })
    ) {
      return "unsafe";
    }
    if (observed.some(({ settled }) => settled !== true)) {
      return "pending";
    }
    return observed.every(({ draftSettled }) => draftSettled === true) ? "disposed" : "unsafe";
  }

  /** Lock against admission withdrawal and material rotation. If commit is uncertain the copy is
   * discarded, but its non-secret use receipt may have committed. Never retry an exchange. */
  async use(
    q: PreparedGitHubUseRequest,
    signal: AbortSignal,
  ): Promise<PreparedGitHubUseResponse | OperationReceipt> {
    let bytes: Buffer | undefined;
    try {
      const result = await this.transaction(async (c) => {
        const decision = await this.recordUse(c, q, signal);
        if ("kind" in decision) {
          return decision;
        }
        const {
          open,
          exchangeId,
          preparationAttemptId,
          materialVersion,
          decisionBy: sendStartBy,
        } = decision;
        const receipt = { exchangeId, preparationAttemptId, materialVersion, sendStartBy };
        if (!open || signal.aborted || Date.now() >= Date.parse(receipt.sendStartBy)) {
          throw new Error("PREPARED_REPOSITORY_GIT_UNAVAILABLE");
        }
        // Under the same material lock, with no await between this check and open.
        bytes = open();
        return { ...receipt, audit: decision.audit };
      });
      if ("kind" in result) {
        return result;
      }
      if (!bytes || signal.aborted || Date.now() >= Date.parse(result.sendStartBy)) {
        throw new Error("PREPARED_REPOSITORY_GIT_UNAVAILABLE");
      }
      this.observeAuthorization(result.audit);
      const { audit: _audit, ...receipt } = result;
      return { ...receipt, value: bytes.toString("utf8") };
    } finally {
      bytes?.fill(0);
    }
  }

  private async recordUse(c: PostgresClient, q: PreparedGitHubUseRequest, signal: AbortSignal) {
    const deadline = Date.parse(q.deadlineAt);
    const valid = (until: number) => !signal.aborted && Date.now() < until;
    const fail = (): never => {
      throw new Error("PREPARED_REPOSITORY_GIT_UNAVAILABLE");
    };
    if (!valid(deadline) || deadline > Date.now() + 30_000) {
      return fail();
    }
    if (!this.nativeBroker) {
      return fail();
    }
    const current = await lockLiveSession(c, q.sessionId);
    const source = current && this.policy(current.session);
    if (!source || !current) {
      return fail();
    }
    const { grant } = source;
    if (
      grant.pushRef !== q.pushRef ||
      !isDeepStrictEqual(current.session.binding.grant, {
        providerInstanceId: q.providerInstanceId,
        repositoryId: q.repositoryId,
        grantId: q.grantId,
      })
    ) {
      return fail();
    }
    // Authority and live-session locks above apply equally to reads of an existing receipt.
    // The grant controls how many drafts may be opened. Every new authorized exchange
    // records possible use, independently of whether it also consumes that one-draft allowance.
    let scope: PullRow["scope"] | undefined;
    if (q.operation === "create-draft-pull") {
      const pull = q.pull;
      if (
        !pull ||
        grant.profile !== "git-ref-draft-pr" ||
        !draftOperationId.test(pull.operationId) ||
        pull.repository !== grant.repository ||
        "refs/heads/" + pull.head !== grant.pushRef ||
        pull.head === pull.base ||
        pull.base !== grant.pullRequestBase ||
        !pull.apiOrigin ||
        pull.apiOrigin !== this.authority.split("#")[0]
      ) {
        return fail();
      }
      const { operationId, apiOrigin, repository, head, base } = pull;
      scope = { operationId, apiOrigin, repository, head, base, repositoryId: q.repositoryId };
      const {
        rows: [prior],
      } = await c.query(`SELECT * FROM ${pulls} WHERE grant_id=$1`, [q.grantId]);
      if (prior) {
        const row = prior as PullRow;
        return pullReceipt(
          row,
          row.admission_id !== current.session.admissionId ||
            row.operation_id !== pull.operationId ||
            row.request_digest_sha256 !== q.requestDigestSha256 ||
            !isDeepStrictEqual(row.scope, scope),
        );
      }
    } else if ("pull" in q && q.pull) {
      return fail();
    }
    // The same transaction keeps both live authority and the selected version locked until the
    // use (and, when applicable, the grant's draft allowance) commits.
    const material = await this.tokens.readWarm(c, source);
    if (!material) {
      return fail();
    }
    const { preparationAttemptId, materialVersion } = material;
    const until = Math.min(
      Date.now() + 5000,
      deadline,
      Number(current.end_ms),
      material.usableUntil,
    );
    if (!valid(until)) {
      return fail();
    }
    const decisionBy = new Date(until).toISOString();
    const { exchangeId, requestDigestSha256 } = q;
    if (scope) {
      // A possibly spent allowance outlives this session, including an unknown commit or send.
      const claim = await c.query(
        `INSERT INTO ${pulls}
         (grant_id,operation_id,receipt_id,admission_id,attempt_id,material_version,request_digest_sha256,scope,send_start_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) ON CONFLICT (grant_id) DO NOTHING RETURNING receipt_id`,
        [
          q.grantId,
          scope.operationId,
          exchangeId,
          current.session.admissionId,
          preparationAttemptId,
          materialVersion,
          requestDigestSha256,
          scope,
          decisionBy,
        ],
      );
      if (!claim.rowCount) {
        return fail();
      }
    }
    await c.query(
      `INSERT INTO occ.prepared_repository_git_uses
    (exchange_id,admission_id,attempt_id,material_version,operation,request_digest_sha256,send_start_by)
    VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        exchangeId,
        current.session.admissionId,
        preparationAttemptId,
        materialVersion,
        q.operation,
        requestDigestSha256,
        decisionBy,
      ],
    );
    const { namespaceId, agentId, revisionId, installationId } = current.session;
    const audit = {
      scope: { namespaceId, agentId, revisionId, installationId },
      receipt: {
        policy: "repository_send" as const,
        receiptId: exchangeId,
        ...(scope && { operationId: scope.operationId }),
      },
    };
    if (!valid(until)) {
      return fail();
    }
    return {
      decisionBy,
      exchangeId,
      requestDigestSha256,
      preparationAttemptId,
      materialVersion,
      open: material.open,
      audit,
    };
  }

  /** The original sender may settle once, including after withdrawal; no authority is released here. */
  async finishPull(receiptId: string, result: PreparedGitHubPullResult): Promise<OperationReceipt> {
    if (!draftOperationId.test(receiptId)) {
      throw new Error("invalid-operation-receipt");
    }
    return this.transaction(async (c) => {
      const {
        rows: [saved],
      } = await c.query(`SELECT * FROM ${pulls} WHERE receipt_id=$1 FOR UPDATE`, [receiptId]);
      const row = saved as PullRow | undefined;
      if (!row || row.settled_at) {
        throw new Error("operation-already-settled");
      }
      if (typeof result === "object" && result && "created" in result) {
        row.projection = validateDraftProjection(result.created, row.scope);
        row.outcome = "created";
      } else if (result === "outcome_unknown" || result === "not-submitted") {
        row.outcome = result;
      } else {
        throw new Error("invalid-operation-result");
      }
      await c.query(
        `UPDATE ${pulls} SET outcome=$2, projection=$3::jsonb, settled_at=clock_timestamp()
        WHERE receipt_id=$1 AND settled_at IS NULL`,
        [receiptId, row.outcome, row.projection],
      );
      return pullReceipt(row);
    });
  }
}
