import { isDeepStrictEqual } from "node:util";
import type pg from "pg";
import type {
  AgentAuditReadPlan,
  AgentAuditReadStep,
  AgentAuditSelection,
} from "../ports/agent-audit.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import type { PostgresPlatformState } from "./postgres-state.ts";
import { archivePointerCurrent, loadArchivePointer } from "./postgres-audit-archive.ts";
import {
  ARCHIVE_READ_MAX_RECORDS,
  ARCHIVE_READ_BATCH,
  archiveRelations,
  archiveUnavailable,
  type ArchiveEvidenceClient,
  type ArchiveRelation,
  type ArchivePosition,
  type ArchiveEvidenceResponse,
} from "./audit-archive-evidence.ts";
import type { ArchiveDescriptor } from "./audit-archive-protected.ts";
import type { ArchiveRecord } from "./audit-archive-catalog.ts";
import {
  findAgentAuditContent,
  findAgentAuditMessageLink,
  listAgentAuditInTransaction,
  type AuditQuery,
} from "./postgres-audit-lifecycle.ts";

type Hot = { id: string; occurredAt: string; action: string; details: Record<string, unknown> };
type HotBatch = { rows: Hot[]; boundary?: ArchivePosition };
type Request =
  | {
      selection: AgentAuditSelection;
      eventId?: never;
      verifyIds?: never;
      contentRef?: never;
      includeDescriptors?: never;
    }
  | {
      eventId: string;
      contentRef?: string;
      includeDescriptors?: boolean;
      selection?: never;
      verifyIds?: readonly string[];
    };
const sourceColumns =
  "id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details";
const input = (parameter: string) => `archive_input AS MATERIALIZED (
  SELECT x.id,x."occurredAt"::timestamptz AS occurred_at,x.kind,x."actorId" AS actor_id,x.action,
    nullif(x."namespaceId",'') AS namespace_id,x."resourceKind" AS resource_kind,x."resourceId" AS resource_id,x.outcome,
    x.details::jsonb AS details,x."agentId" AS agent_id
  FROM jsonb_to_recordset(${parameter}::jsonb) AS x(id text,"occurredAt" text,kind text,"actorId" text,action text,"namespaceId" text,"resourceKind" text,"resourceId" text,outcome text,details text,"agentId" text)
)`;
const descriptorInput = (parameter: string) => `archive_descriptor_input AS MATERIALIZED (
 SELECT x."eventId" AS event_id,x.ordinal::smallint AS ordinal,x."namespaceId" AS namespace_id,x."agentId" AS agent_id,x.kind,x.status AS original_status,x."policyVersion" AS policy_version,x.ref::uuid AS ref,x."expiresAt"::timestamptz AS expires_at,x."removedAt"::timestamptz AS removed_at,x."removalReason" AS removal_reason
 FROM jsonb_to_recordset(${parameter}::jsonb) AS x("eventId" text,ordinal integer,"namespaceId" text,"agentId" text,kind text,status text,"policyVersion" text,ref text,"expiresAt" text,"removedAt" text,"removalReason" text)
)`;
function overlay(
  query: AuditQuery,
  records: readonly ArchiveRecord[],
  descriptors: readonly ArchiveDescriptor[],
  boundary?: ArchivePosition,
): AuditQuery {
  return async (statement, parameters = []) => {
    const values = [...parameters];
    let selected = statement
      .replaceAll("occ.audit_events", "audit_source")
      .replaceAll("occ.audit_content_descriptors", "audit_descriptors");
    // A verified archive record carries the historical owner even after the
    // operational revision has been removed.
    selected = selected
      .replaceAll(
        "SELECT revision_id AS id FROM occ.deleted_agent_revisions WHERE namespace_id=$1 AND agent_id=$2",
        "SELECT revision_id AS id FROM occ.deleted_agent_revisions WHERE namespace_id=$1 AND agent_id=$2 UNION SELECT resource_id AS id FROM archive_input WHERE resource_kind='agent_revision' AND namespace_id=$1 AND agent_id=$2",
      )
      .replaceAll(
        "UNION ALL SELECT revision_id AS id FROM occ.deleted_agent_revisions",
        "UNION SELECT revision_id AS id FROM occ.deleted_agent_revisions",
      );
    if (boundary && statement.includes("AND occurred_at >= $3::timestamptz")) {
      const at = `$${values.length + 1}`;
      const id = `$${values.length + 2}`;
      selected = selected.replaceAll(
        "AND occurred_at >= $3::timestamptz",
        `AND (occurred_at,id)>=(${at}::timestamptz,${id}::text) AND occurred_at >= $3::timestamptz`,
      );
      values.push(boundary.occurredAt, boundary.id);
    }
    const archiveSql = input(`$${values.length + 1}`);
    const descriptorSql = descriptorInput(`$${values.length + 2}`);
    return query(
      `WITH ${archiveSql}, ${descriptorSql}, audit_descriptors AS NOT MATERIALIZED (
      SELECT d.event_id,d.ordinal,d.namespace_id,d.agent_id,d.kind,d.original_status,d.policy_version,d.ref,CASE WHEN a.expires_at IS NULL THEN d.expires_at ELSE least(d.expires_at,a.expires_at) END AS expires_at,coalesce(d.removed_at,a.removed_at) AS removed_at,coalesce(d.removal_reason,a.removal_reason) AS removal_reason FROM occ.audit_content_descriptors d LEFT JOIN archive_descriptor_input a USING(event_id,ordinal)
      UNION ALL SELECT a.* FROM archive_descriptor_input a WHERE NOT EXISTS(SELECT 1 FROM occ.audit_content_descriptors d WHERE d.event_id=a.event_id AND d.ordinal=a.ordinal)
    ), audit_source AS NOT MATERIALIZED (
      SELECT ${sourceColumns} FROM occ.audit_events e WHERE NOT EXISTS (SELECT 1 FROM archive_input a WHERE a.id=e.id)
      UNION ALL SELECT ${sourceColumns} FROM archive_input
    ) ${selected}`,
      [...values, JSON.stringify(records), JSON.stringify(descriptors)],
    );
  };
}

/** State owns the fenced selection; its collaborator performs only private archive I/O. */
export function postgresUnifiedAudit(
  state: PostgresPlatformState,
  client: ArchiveEvidenceClient | undefined,
) {
  const query =
    (unit: PlatformUnitOfWork): AuditQuery =>
    (sql, values) =>
      state.queryInTransaction(unit, sql, values);
  const db = (unit: PlatformUnitOfWork) =>
    ({ query: query(unit) }) as unknown as Pick<pg.PoolClient, "query">;
  async function hot(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    request: Request,
  ): Promise<HotBatch> {
    const parameters: unknown[] = [namespaceId, agentId];
    let predicate: string;
    if (request.selection) {
      const s = request.selection;
      parameters.push(s.start, s.end, s.after?.occurredAt ?? null, s.after?.id ?? null);
      predicate = `${(s.projectionVersion ?? 5) === 5 ? "e.action <> 'agent.tool_attempt.authorized' AND " : ""}e.occurred_at BETWEEN $3::timestamptz AND $4::timestamptz AND ($5::timestamptz IS NULL OR (e.occurred_at,e.id)<($5::timestamptz,$6::text))`;
    } else {
      parameters.push(request.verifyIds ?? request.eventId);
      predicate = request.verifyIds ? "e.id=ANY($3::text[])" : "e.id=$3";
    }
    const result = await query(unit)(
      `SELECT e.id,to_char(e.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",e.action,coalesce(e.details,'{}'::jsonb) AS details FROM occ.audit_events e
      WHERE e.namespace_id=$1 AND occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details)=$2 AND ${predicate}
      ORDER BY e.occurred_at DESC,e.id DESC LIMIT ${ARCHIVE_READ_BATCH + 1}`,
      parameters,
    );
    const rows = (result.rows as Hot[]).slice(0, ARCHIVE_READ_BATCH);
    const last = rows.at(-1);
    return {
      rows,
      ...(result.rows.length > ARCHIVE_READ_BATCH && last
        ? { boundary: { occurredAt: last.occurredAt, id: last.id } }
        : {}),
    };
  }
  async function prepare<T>(
    unit: PlatformUnitOfWork,
    namespaceId: string,
    agentId: string,
    request: Request,
    finish: (
      q: AuditQuery,
      installationId: string,
      boundary: ArchivePosition | undefined,
      unit: PlatformUnitOfWork,
      response: ArchiveEvidenceResponse,
    ) => Promise<AgentAuditReadStep<PlatformUnitOfWork, T>>,
  ): Promise<AgentAuditReadPlan<PlatformUnitOfWork, T> | undefined> {
    const installation = await unit.installations.getInstallation();
    if (!installation) {
      return archiveUnavailable();
    }
    const pointer = await loadArchivePointer(db(unit), installation.id);
    if (!pointer) {
      const pending = await query(unit)(
        "SELECT cleanup_epoch FROM occ.audit_archive_state WHERE installation_id=$1 AND cleanup_epoch IS NOT NULL",
        [installation.id],
      );
      if (pending.rows.length) {
        return { load: async () => archiveUnavailable() };
      }
      return undefined;
    }
    const selected = await hot(unit, namespaceId, agentId, request);
    const relations: ArchiveRelation[] = selected.rows.flatMap((row) =>
      archiveRelations(row.action, row.details),
    );
    return {
      async load() {
        if (!client) {
          return archiveUnavailable();
        }
        const scope = { installationId: installation.id, namespaceId, agentId };
        const requested = request.selection
          ? { selection: request.selection }
          : {
              eventId: request.eventId,
              ...(request.contentRef ? { contentRef: request.contentRef } : {}),
              ...(request.includeDescriptors ? { includeDescriptors: true } : {}),
            };
        const hotIds = [
          ...new Set([...selected.rows.map((row) => row.id), ...(request.verifyIds ?? [])]),
        ];
        const response = await client.read({
          pointer,
          scope,
          ...requested,
          hotIds,
          relations,
          ...(selected.boundary ? { hotBoundary: selected.boundary } : {}),
        });
        const { records, descriptors, legacyDescriptorIds, boundary } = response;
        if (
          !Array.isArray(records) ||
          typeof response.identityCoverage !== "boolean" ||
          !Array.isArray(descriptors) ||
          !Array.isArray(legacyDescriptorIds) ||
          legacyDescriptorIds.length > records.length ||
          new Set(legacyDescriptorIds).size !== legacyDescriptorIds.length ||
          legacyDescriptorIds.some((id) => !records.some((r) => r.id === id)) ||
          descriptors.length > ARCHIVE_READ_MAX_RECORDS * 16 ||
          descriptors.some(
            (d) =>
              d.namespaceId !== namespaceId ||
              d.agentId !== agentId ||
              !records.some((r) => r.id === d.eventId),
          ) ||
          records.length > ARCHIVE_READ_MAX_RECORDS ||
          new Set(records.map((r) => r.id)).size !== records.length ||
          records.some(
            (r) =>
              r.installationId !== installation.id ||
              r.namespaceId !== namespaceId ||
              r.agentId !== agentId ||
              typeof r.details !== "string",
          )
        ) {
          return archiveUnavailable();
        }
        return async (currentUnit) => {
          await query(currentUnit)(
            "SELECT installation_id FROM occ.audit_archive_state WHERE installation_id=$1 FOR SHARE",
            [installation.id],
          );
          if (
            !(await archivePointerCurrent(db(currentUnit), pointer)) ||
            !isDeepStrictEqual(selected, await hot(currentUnit, namespaceId, agentId, request))
          ) {
            return archiveUnavailable();
          }
          if (records.length) {
            const expired = await query(currentUnit)(
              `WITH ${input("$1")} SELECT 1 FROM archive_input a CROSS JOIN occ.audit_metadata_retention_policy p
              WHERE p.installation_id=$2 AND p.retention_days IS NOT NULL AND a.occurred_at<statement_timestamp()-make_interval(days=>p.retention_days) LIMIT 1`,
              [JSON.stringify(records), installation.id],
            );
            if (expired.rows.length) {
              return archiveUnavailable();
            }
            const result = await query(currentUnit)(
              `WITH ${input("$1")} SELECT a.id FROM archive_input a JOIN occ.audit_events e ON e.id=a.id
              WHERE e.kind IS DISTINCT FROM a.kind OR e.actor_id IS DISTINCT FROM a.actor_id OR e.action IS DISTINCT FROM a.action
                OR e.namespace_id IS DISTINCT FROM a.namespace_id OR e.resource_kind IS DISTINCT FROM a.resource_kind
                OR e.resource_id IS DISTINCT FROM a.resource_id OR e.outcome IS DISTINCT FROM a.outcome OR coalesce(e.details,'{}'::jsonb) IS DISTINCT FROM a.details
                OR (e.occurred_at IS DISTINCT FROM a.occurred_at AND a.kind<>'runtime_activity' AND coalesce(a.details->'__occAuditMetadata'->>'source','') NOT IN ('openclaw','codex')) LIMIT 1`,
              [JSON.stringify(records)],
            );
            if (result.rows.length) {
              return archiveUnavailable();
            }
            if (legacyDescriptorIds.length) {
              const retained = await query(currentUnit)(
                "SELECT id FROM occ.audit_events WHERE id=ANY($1::text[])",
                [legacyDescriptorIds],
              );
              if (retained.rows.length !== legacyDescriptorIds.length) {
                return archiveUnavailable();
              }
            }
            const mismatched =
              request.contentRef ||
              request.includeDescriptors ||
              request.selection?.projectionVersion === 6
                ? await query(currentUnit)(
                    `WITH ${descriptorInput("$1")} SELECT 1 FROM occ.audit_content_descriptors d WHERE d.event_id=ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM archive_descriptor_input a WHERE a.event_id=d.event_id AND a.ordinal=d.ordinal AND a.namespace_id=d.namespace_id AND a.agent_id=d.agent_id AND a.kind=d.kind AND a.original_status=d.original_status AND a.policy_version=d.policy_version AND a.ref IS NOT DISTINCT FROM d.ref) LIMIT 1`,
                    [
                      JSON.stringify(descriptors),
                      records.filter((r) => !legacyDescriptorIds.includes(r.id)).map((r) => r.id),
                    ],
                  )
                : { rows: [] };
            if (mismatched.rows.length) {
              return archiveUnavailable();
            }
          }
          return finish(
            overlay(query(currentUnit), records, descriptors, boundary),
            installation.id,
            boundary,
            currentUnit,
            response,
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
        const entries = await listAgentAuditInTransaction(q, async () => id, namespaceId, agentId, {
          ...selection,
          limit: remaining,
        });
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
            {
              eventId: ids[0]!,
              verifyIds: ids,
              includeDescriptors: original.projectionVersion === 6,
            },
            async (verifiedQuery, installationId) => {
              const selectedQuery: AuditQuery = (statement, parameters = []) =>
                verifiedQuery(
                  statement.replaceAll(
                    "AND occurred_at >= $3::timestamptz",
                    `AND id=ANY($${parameters.length + 1}::text[]) AND occurred_at >= $3::timestamptz`,
                  ),
                  [...parameters, ids],
                );
              const current = await listAgentAuditInTransaction(
                selectedQuery,
                async () => installationId,
                namespaceId,
                agentId,
                original,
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
    async storageIdentity(unit: PlatformUnitOfWork) {
      const installation = await unit.installations.getInstallation();
      if (!installation) {
        return archiveUnavailable();
      }
      const pointer = await loadArchivePointer(db(unit), installation.id);
      return pointer ? JSON.stringify(pointer) : null;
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
      prepare(
        unit,
        namespaceId,
        agentId,
        { eventId, contentRef: ref },
        async (q, _id, _boundary, _currentUnit, response) => {
          if (
            !response.records.some((r) => r.id === eventId) ||
            response.legacyDescriptorIds.includes(eventId)
          ) {
            return {
              kind: "ready",
              value: await findAgentAuditContent(q, namespaceId, agentId, eventId, ref),
            };
          }
          const found = await q(
            `SELECT d.ordinal,d.kind,d.original_status,d.policy_version,d.ref::text AS ref,d.expires_at,p.key_id,p.media_type,encode(sha256(p.sealed),'hex') AS sealed_sha256 FROM occ.audit_content_descriptors d LEFT JOIN occ.audit_content_payloads p ON p.ref=d.ref WHERE d.namespace_id=$1 AND d.agent_id=$2 AND d.event_id=$3 AND d.ref=$4::uuid AND d.removed_at IS NULL AND d.expires_at>clock_timestamp()`,
            [namespaceId, agentId, eventId, ref],
          );
          const d = found.rows[0] as
            | {
                ordinal: number;
                kind: string;
                original_status: string;
                policy_version: string;
                ref: string;
                expires_at: Date;
                key_id: string | null;
                media_type: string | null;
                sealed_sha256: string | null;
              }
            | undefined;
          if (!d) {
            return { kind: "ready", value: undefined };
          }
          const item = response.protectedContent;
          if (
            !item ||
            item.ordinal !== d.ordinal ||
            item.payload.descriptor.kind !== d.kind ||
            item.payload.descriptor.status !== d.original_status ||
            item.payload.descriptor.capturePolicyVersion !== d.policy_version ||
            !("ref" in item.payload.descriptor) ||
            item.payload.descriptor.ref !== ref ||
            Date.parse(item.payload.expiresAt) < d.expires_at.getTime() ||
            (d.sealed_sha256 !== null &&
              (d.sealed_sha256 !== item.ciphertextSha256 ||
                d.key_id !== item.payload.keyId ||
                d.media_type !== item.payload.mediaType))
          ) {
            return archiveUnavailable();
          }
          return { kind: "ready", value: item.payload };
        },
      ),
  };
}
