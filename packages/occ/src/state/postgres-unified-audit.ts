import { isDeepStrictEqual } from "node:util";
import type {
  AgentAuditReadPlan,
  AgentAuditReadStep,
  AgentAuditSelection,
} from "../ports/agent-audit.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type { PostgresPlatformState } from "./postgres-state.ts";
import {
  ARCHIVE_READ_MAX_RECORDS,
  ARCHIVE_READ_BATCH,
  archiveUnavailable,
  type ArchiveEvidenceClient,
  type ArchiveVolume,
  type ArchiveMember,
  type ArchivePosition,
} from "./audit-archive-evidence.ts";
import {
  archiveInput,
  findAgentAuditContent,
  findAgentAuditMessageLink,
  listAgentAuditInTransaction,
  type AuditQuery,
  type AuditProjection,
} from "./postgres-audit-lifecycle.ts";

type Candidate = ArchivePosition & { action: string; relation: string | null };
type IndexedMember = ArchiveMember & { namespace_id: string; agent_id: string; state: string };
type Request =
  | { selection: AgentAuditSelection; eventId?: never; verifyIds?: never }
  | { eventId: string; selection?: never; verifyIds?: readonly string[] };

/** State owns the fenced selection; its collaborator performs only private archive I/O. */
export function postgresUnifiedAudit(
  state: PostgresPlatformState,
  client: ArchiveEvidenceClient | undefined,
) {
  const query =
    (unit: PlatformUnitOfWork): AuditQuery =>
    (sql, values) =>
      state.queryInTransaction(unit, sql, values);
  async function volume(
    unit: PlatformUnitOfWork,
    installationId: string,
  ): Promise<ArchiveVolume | undefined> {
    const { rows } = await query(unit)(
      `SELECT installation_id AS "installationId", location_id AS "locationId", volume_id AS "volumeId",volume_verified
       FROM occ.audit_archive_read_volume WHERE installation_id=$1`,
      [installationId],
    );
    const row = rows[0] as (ArchiveVolume & { volume_verified: boolean }) | undefined;
    if (!row?.volume_verified) {
      const published = await query(unit)("SELECT 1 FROM occ.audit_archive_read_members LIMIT 1");
      if (published.rows.length) {
        return archiveUnavailable();
      }
      return undefined;
    }
    return {
      installationId: row.installationId,
      locationId: row.locationId,
      volumeId: row.volumeId,
    };
  }

  // Search both indexes in the same order. A member always wins over its SQL copy.
  // Its original exact timestamp also determines the position of a retried event.
  async function select(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    request: Request,
  ) {
    const parameters: unknown[] = [namespaceId, agentId];
    const s = request.selection;
    if (s) {
      parameters.push(s.start, s.end, s.after?.occurredAt ?? null, s.after?.id ?? null);
    } else {
      parameters.push(request.verifyIds ?? [request.eventId]);
    }
    const predicate = (id: string) =>
      s
        ? `${(s.projectionVersion ?? 5) === 5 ? "action <> 'agent.tool_attempt.authorized' AND " : ""}occurred_at BETWEEN $3::timestamptz AND $4::timestamptz
          AND ($5::timestamptz IS NULL OR (occurred_at,${id})<($5::timestamptz,$6::text))`
        : `${id}=ANY($3::text[])`;
    const result = await query(unit)(
      `SELECT id,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",action,relation
       FROM (
         (SELECT e.id,e.occurred_at,e.action,occ.audit_archive_relation(e.action,e.details) AS relation
          FROM occ.audit_events e
          WHERE namespace_id=$1 AND ${predicate("e.id")}
            AND occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details)=$2
            AND NOT EXISTS (SELECT 1 FROM occ.audit_archive_read_members m WHERE m.event_id=e.id
                            AND m.namespace_id=$1 AND m.agent_id=$2)
          ORDER BY occurred_at DESC,id DESC LIMIT ${ARCHIVE_READ_BATCH + 1})
         UNION ALL
         (SELECT event_id,occurred_at,action,relation FROM occ.audit_archive_read_members
          WHERE namespace_id=$1 AND agent_id=$2 AND ${predicate("event_id")}
          ORDER BY occurred_at DESC,event_id DESC LIMIT ${ARCHIVE_READ_BATCH + 1})
       ) candidates ORDER BY occurred_at DESC,id DESC LIMIT ${ARCHIVE_READ_BATCH + 1}`,
      parameters,
    );
    const rows = (result.rows as Candidate[]).slice(0, ARCHIVE_READ_BATCH);
    const last = rows.at(-1);
    const boundary =
      result.rows.length > ARCHIVE_READ_BATCH && last
        ? { occurredAt: last.occurredAt, id: last.id }
        : undefined;
    // Include evidence outside the requested window without widening the public page.
    const relations = rows.flatMap((r) =>
      r.relation &&
      (r.action === "openclaw.runtime.tool_content.linked" ||
        r.action.startsWith("openclaw.agents.chat."))
        ? [r.relation]
        : [],
    );
    const found = await query(unit)(
      `SELECT m.event_id AS id,m.namespace_id,m.agent_id,m.action,m.segment_id::text AS "segmentId",
          to_char(m.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
          m.ordinal,m.sha256,m.bytes,m.row_count AS "rowCount",m.state
        FROM occ.audit_archive_read_members m
        WHERE m.event_id=ANY($3::text[]) OR (m.namespace_id=$1 AND m.agent_id=$2
          AND m.relation=ANY($4::text[]) AND m.action IN ('openclaw.runtime.turn.started',
            'openclaw.runtime.turn.completed','openclaw.runtime.approval.resolved','openclaw.runtime.tool_content.linked'))
        ORDER BY m.event_id LIMIT ${ARCHIVE_READ_MAX_RECORDS + 1}`,
      [namespaceId, agentId, rows.map((row) => row.id), relations],
    );
    if (found.rows.length > ARCHIVE_READ_MAX_RECORDS) {
      return archiveUnavailable();
    }
    const members = (found.rows as IndexedMember[]).map(
      ({ namespace_id, agent_id, state, ...m }) => {
        if (
          namespace_id !== namespaceId ||
          agent_id !== agentId ||
          (state !== "live" && state !== "dirty")
        ) {
          return archiveUnavailable();
        }
        return m;
      },
    );
    return { rows, boundary, members };
  }
  async function prepare<T>(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    request: Request,
    finish: (
      q: AuditProjection,
      installationId: string,
      boundary: ArchivePosition | undefined,
      unit: PlatformUnitOfWork,
    ) => Promise<AgentAuditReadStep<PlatformUnitOfWork, T>>,
  ): Promise<AgentAuditReadPlan<PlatformUnitOfWork, T> | undefined> {
    const installation = await unit.installations.getInstallation();
    if (!installation) {
      return archiveUnavailable();
    }
    const source = await volume(unit, installation.id);
    if (!source) {
      return undefined;
    }
    const selected = await select(unit, namespaceId, agentId, request);
    const { members, boundary } = selected;
    return {
      async load() {
        const records = members.length
          ? (
              await (client ?? archiveUnavailable()).read({
                volume: source,
                scope: { namespaceId, agentId },
                members,
              })
            ).records
          : [];
        if (
          !Array.isArray(records) ||
          records.length !== members.length ||
          records.some(
            (r, i) =>
              !r ||
              r.id !== members[i]!.id ||
              r.occurredAt !== members[i]!.occurredAt ||
              r.action !== members[i]!.action ||
              r.installationId !== installation.id ||
              r.namespaceId !== namespaceId ||
              r.agentId !== agentId ||
              typeof r.details !== "string",
          )
        ) {
          return archiveUnavailable();
        }
        return async (currentUnit) => {
          if (members.length) {
            const held = await query(currentUnit)(
              "SELECT occ.hold_audit_archive_members($1::text[]) AS held",
              [members.map((m) => m.id)],
            );
            if ((held.rows[0] as { held: boolean } | undefined)?.held !== true) {
              return archiveUnavailable();
            }
          }
          // Compare the volume and the exact selected segment versions after private I/O.
          // Unrelated publication never invalidates this page.
          if (
            !isDeepStrictEqual(source, await volume(currentUnit, installation.id)) ||
            !isDeepStrictEqual(selected, await select(currentUnit, namespaceId, agentId, request))
          ) {
            return archiveUnavailable();
          }
          if (records.length) {
            const expired = await query(currentUnit)(
              `WITH ${archiveInput("$1")} SELECT 1 FROM archive_input a CROSS JOIN occ.audit_metadata_retention_policy p
              WHERE p.installation_id=$2 AND p.retention_days IS NOT NULL AND a.occurred_at<statement_timestamp()-make_interval(days=>p.retention_days) LIMIT 1`,
              [JSON.stringify(records), installation.id],
            );
            if (expired.rows.length) {
              return archiveUnavailable();
            }
            const result = await query(currentUnit)(
              `WITH ${archiveInput("$1")} SELECT a.id FROM archive_input a JOIN occ.audit_events e ON e.id=a.id
              WHERE e.kind IS DISTINCT FROM a.kind OR e.actor_id IS DISTINCT FROM a.actor_id OR e.action IS DISTINCT FROM a.action
                OR e.namespace_id IS DISTINCT FROM a.namespace_id OR e.resource_kind IS DISTINCT FROM a.resource_kind
                OR e.resource_id IS DISTINCT FROM a.resource_id OR e.outcome IS DISTINCT FROM a.outcome OR coalesce(e.details,'{}'::jsonb) IS DISTINCT FROM a.details
                OR (e.occurred_at IS DISTINCT FROM a.occurred_at AND a.kind<>'runtime_activity' AND coalesce(a.details->'__occAuditMetadata'->>'source','') NOT IN ('openclaw','codex')) LIMIT 1`,
              [JSON.stringify(records)],
            );
            if (result.rows.length) {
              return archiveUnavailable();
            }
          }
          return finish(
            { query: query(currentUnit), records },
            installation.id,
            boundary,
            currentUnit,
          );
        };
      },
    };
  }
  async function page(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    original: AgentAuditSelection,
    selection: AgentAuditSelection,
    accumulated: readonly import("@openclaw-enterprise/contracts").AgentAuditEntry[] = [],
    passes = 0,
  ): Promise<
    | AgentAuditReadPlan<
        PlatformUnitOfWork,
        readonly import("@openclaw-enterprise/contracts").AgentAuditEntry[]
      >
    | undefined
  > {
    return prepare(
      unit,
      namespaceId,
      agentId,
      { selection },
      async (q, id, boundary, currentUnit) => {
        const remaining = Math.max(0, original.limit - accumulated.length);
        const entries = await listAgentAuditInTransaction(
          q,
          async () => id,
          namespaceId,
          agentId,
          { ...selection, limit: remaining },
          boundary ? { boundary } : undefined,
        );
        const combined = [...accumulated, ...entries].slice(0, original.limit + 1);
        if (combined.length > original.limit || !boundary) {
          if (passes === 0 || combined.length === 0) {
            return { kind: "ready", value: combined };
          }
          const ids = combined.map((entry) => entry.id);
          const verify = await prepare(
            currentUnit,
            namespaceId,
            agentId,
            { eventId: ids[0]!, verifyIds: ids },
            async (verifiedQuery, installationId) => {
              const current = await listAgentAuditInTransaction(
                verifiedQuery,
                async () => installationId,
                namespaceId,
                agentId,
                original,
                { eventIds: ids },
              );
              if (!isDeepStrictEqual(current, combined)) {
                return archiveUnavailable();
              }
              return { kind: "ready", value: combined };
            },
          );
          if (!verify) {
            return archiveUnavailable();
          }
          return { kind: "load", plan: verify };
        }
        if (
          selection.after &&
          !(
            boundary.occurredAt < selection.after.occurredAt ||
            (boundary.occurredAt === selection.after.occurredAt && boundary.id < selection.after.id)
          )
        ) {
          return archiveUnavailable();
        }
        const next = await page(
          currentUnit,
          namespaceId,
          agentId,
          original,
          { ...selection, after: boundary },
          combined,
          passes + 1,
        );
        if (!next) {
          return archiveUnavailable();
        }
        return { kind: "load", plan: next };
      },
    );
  }
  return {
    async storageIdentity(unit: PlatformUnitOfWork, eventId: string) {
      const result = await query(unit)(
        `SELECT a.installation_id,a.location_id,a.volume_id,m.segment_id,m.ordinal,m.sha256
           FROM occ.audit_archive_read_members m
           CROSS JOIN occ.audit_archive_read_volume a WHERE m.event_id=$1`,
        [eventId],
      );
      return result.rows[0] ? JSON.stringify(result.rows[0]) : null;
    },
    prepareList: (
      unit: PlatformUnitOfWork,
      namespaceId: string,
      agentId: string,
      selection: AgentAuditSelection,
    ) => page(unit, namespaceId, agentId, selection, selection),
    prepareMessage: (
      unit: PlatformUnitOfWork,
      namespaceId: string,
      agentId: string,
      eventId: string,
    ) =>
      prepare(unit, namespaceId, agentId, { eventId }, async (q, id) => ({
        kind: "ready",
        value: await findAgentAuditMessageLink(q, async () => id, namespaceId, agentId, eventId),
      })),
    prepareContent: (
      unit: PlatformUnitOfWork,
      namespaceId: string,
      agentId: string,
      eventId: string,
      ref: string,
    ) =>
      prepare(unit, namespaceId, agentId, { eventId }, async (q) => ({
        kind: "ready",
        value: await findAgentAuditContent(q, namespaceId, agentId, eventId, ref),
      })),
  };
}
