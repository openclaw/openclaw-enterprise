import { createHash } from "node:crypto";
import {
  AuditEventFactory,
  auditContentCipher,
  effectiveCapturePolicy,
  type AuditContentSecret,
  type BackgroundAuditDelivery,
  type EffectiveCapturePolicy,
} from "@openclaw-enterprise/audit";
import type { AuditEvent } from "@openclaw-enterprise/contracts";
import type { AuditCaptureObserver, CaptureItem } from "../audit-capture-observer.ts";
import {
  DependencyUnavailableError,
  ResourceConflictError,
  ScopeViolationError,
} from "../errors.ts";
import type { PlatformUnitOfWork } from "../ports/platform-unit-of-work.ts";
import { decodeQueryRows, text, type PostgresRow } from "./postgres-audit-client.ts";
import { boundAgentAuditTransaction } from "./postgres-audit-lifecycle.ts";
import { effectiveCapturePolicyFromRow, postgresAuditPolicy } from "./postgres-audit-policy.ts";

export interface GatewayRuntimeAuditGrant {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly agentRevisionId: string;
  readonly runtimeSource: "openclaw" | "codex";
}

export type StoredGatewayRuntimeGrant = GatewayRuntimeAuditGrant & {
  readonly tokenDigest: string;
};

export interface GatewayRuntimeReplayRegistration {
  readonly endpoint: string;
  readonly replayVerifier: string;
}

export interface GatewayRuntimeReplayScope {
  readonly revisionId: string;
  readonly source: "openclaw" | "codex";
  readonly endpoint: string;
  readonly verifier: string;
}

export interface PostgresRuntimeAuditHost {
  transactReadCommitted<T>(work: (unit: PlatformUnitOfWork) => Promise<T>): Promise<T>;
  readStatement(
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<readonly PostgresRow[]>;
  queryInTransaction(
    unit: PlatformUnitOfWork,
    statement: string,
    parameters?: readonly unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>;
  appendAuditRowsInTransaction(
    unit: PlatformUnitOfWork,
    events: readonly AuditEvent[],
  ): Promise<void>;
  appendRuntimeAuditRowInTransaction(unit: PlatformUnitOfWork, event: AuditEvent): Promise<void>;
  readonly auditDelivery: BackgroundAuditDelivery;
  readonly captureObserver: AuditCaptureObserver;
}

const SANDBOX_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function assertSandboxUuid(sandboxId: string): void {
  if (!SANDBOX_UUID_PATTERN.test(sandboxId)) {
    throw new ScopeViolationError("The Sandbox ID must be a lowercase UUID.");
  }
}

export function postgresRuntimeAudit(host: PostgresRuntimeAuditHost) {
  async function bound(unit: PlatformUnitOfWork): Promise<void> {
    await boundAgentAuditTransaction((statement, parameters) =>
      host.queryInTransaction(unit, statement, parameters),
    );
  }

  function auditPolicy(unit: PlatformUnitOfWork) {
    return postgresAuditPolicy((statement, values) =>
      host.queryInTransaction(unit, statement, values),
    );
  }

  async function lockGatewayRuntimeAuditAgent(
    unit: PlatformUnitOfWork,
    tokenDigest: string,
  ): Promise<boolean> {
    // Lock the Agent before its grant row so appends match register/remove lock order
    // regardless of the join plan in the credential query below.
    const locked = await host.queryInTransaction(
      unit,
      `SELECT id FROM occ.agents
       WHERE (namespace_id, id) = (
         SELECT namespace_id, agent_id FROM occ.gateway_runtime_audit_grants WHERE token_digest = $1
       ) AND status = 'active'
       FOR SHARE`,
      [tokenDigest],
    );
    return locked.rows.length === 1;
  }

  async function appendRuntimeAuditEvidence(
    unit: PlatformUnitOfWork,
    row: PostgresRow,
    build: (installationId: string, grant: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<void> {
    const installation = await unit.installations.getInstallation();
    if (installation === undefined) {
      throw new ScopeViolationError("A runtime audit event requires an Installation.");
    }
    await host.appendRuntimeAuditRowInTransaction(
      unit,
      build(installation.id, {
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        agentRevisionId: text(row, "revision_id"),
        runtimeSource: text(row, "runtime_source") as GatewayRuntimeAuditGrant["runtimeSource"],
      }),
    );
  }

  async function withGatewayRuntimeAuditGrant<T>(
    tokenDigest: string,
    work: (
      unit: PlatformUnitOfWork,
      installationId: string,
      grant: GatewayRuntimeAuditGrant,
    ) => Promise<T>,
  ): Promise<T | undefined> {
    return host.transactReadCommitted(async (unit) => {
      await bound(unit);
      if (!(await lockGatewayRuntimeAuditAgent(unit, tokenDigest))) {
        return undefined;
      }
      // Hold the credential through COMMIT. A revoked credential must not authorize a later append.
      const result = await host.queryInTransaction(
        unit,
        `SELECT credential.namespace_id, credential.agent_id, credential.revision_id, credential.runtime_source
         FROM occ.gateway_runtime_audit_grants AS credential
         JOIN occ.agent_revisions AS revision
           ON (revision.namespace_id, revision.agent_id, revision.id) =
              (credential.namespace_id, credential.agent_id, credential.revision_id)
         JOIN occ.agents AS agent ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
         WHERE credential.token_digest = $1 AND agent.status = 'active'
           AND revision.admitted_spec #>> '{harness,id}' = credential.runtime_source
         FOR SHARE OF agent FOR KEY SHARE OF credential`,
        [tokenDigest],
      );
      const row = decodeQueryRows(result)[0];
      if (row === undefined) {
        return undefined;
      }
      const installation = await unit.installations.getInstallation();
      if (!installation) {
        throw new ScopeViolationError("A runtime audit event requires an Installation.");
      }
      return work(unit, installation.id, {
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        agentRevisionId: text(row, "revision_id"),
        runtimeSource: text(row, "runtime_source") as GatewayRuntimeAuditGrant["runtimeSource"],
      });
    });
  }

  async function registerGatewayRuntimeGrant(
    grant: StoredGatewayRuntimeGrant,
    replay: GatewayRuntimeReplayRegistration,
  ): Promise<void> {
    const scope = [grant.namespaceId, grant.agentId, grant.agentRevisionId, grant.runtimeSource];
    await host.transactReadCommitted(async (unit) => {
      await bound(unit);
      // Serialize enrollment for one Agent. A retry can reuse only its own credential.
      const eligible = await host.queryInTransaction(
        unit,
        `SELECT revision.id FROM occ.agent_revisions AS revision
         JOIN occ.agents AS agent ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
         WHERE (revision.namespace_id, revision.agent_id, revision.id) = ($1, $2, $3)
           AND agent.status = 'active' AND revision.admitted_spec #>> '{harness,id}' = $4
         FOR NO KEY UPDATE OF agent`,
        scope,
      );
      if (eligible.rows.length !== 1) {
        throw new ScopeViolationError(
          "The runtime audit credential requires a matching Agent revision.",
        );
      }
      // The controller-owned Secret holds the current credential. A grant left by a lost
      // Secret is stale for this exact revision and source. Another revision's grant is
      // never replaced: the token digest stays unique.
      // Preserve any live Sandbox binding across grant replacement so ON DELETE CASCADE
      // cannot leave a running Sandbox unbound.
      const replaced = await host.queryInTransaction(
        unit,
        `SELECT 1 FROM occ.gateway_runtime_audit_grants
         WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)
           AND token_digest <> $5
         FOR UPDATE`,
        [...scope, grant.tokenDigest],
      );
      let preservedSandboxId: string | undefined;
      if (replaced.rows.length > 0) {
        const binding = await host.queryInTransaction(
          unit,
          `SELECT sandbox_id FROM occ.sandbox_runtime_audit_bindings
           WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3)
           FOR UPDATE`,
          [grant.namespaceId, grant.agentId, grant.agentRevisionId],
        );
        const existingBinding = decodeQueryRows(binding)[0];
        if (existingBinding !== undefined) {
          preservedSandboxId = text(existingBinding, "sandbox_id");
        }
        await host.queryInTransaction(
          unit,
          `DELETE FROM occ.gateway_runtime_audit_grants
           WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)
             AND token_digest <> $5`,
          [...scope, grant.tokenDigest],
        );
      }
      await host.queryInTransaction(
        unit,
        `INSERT INTO occ.gateway_runtime_audit_grants
           (namespace_id, agent_id, revision_id, runtime_source, token_digest)
         SELECT $1, $2, $3, $4, $5
         WHERE NOT EXISTS (
           SELECT FROM occ.gateway_runtime_audit_grants
           WHERE (namespace_id, agent_id, revision_id, runtime_source, token_digest) = ($1, $2, $3, $4, $5)
           FOR KEY SHARE
         )`,
        [...scope, grant.tokenDigest],
      );
      if (preservedSandboxId !== undefined) {
        await host.queryInTransaction(
          unit,
          `INSERT INTO occ.sandbox_runtime_audit_bindings
             (namespace_id, agent_id, revision_id, sandbox_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (namespace_id, agent_id, revision_id) DO NOTHING`,
          [grant.namespaceId, grant.agentId, grant.agentRevisionId, preservedSandboxId],
        );
      }
      await host.queryInTransaction(
        unit,
        `INSERT INTO occ.gateway_runtime_audit_replay_verifiers
           (namespace_id, agent_id, revision_id, runtime_source, token_digest, endpoint, replay_verifier)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (token_digest) DO NOTHING`,
        [...scope, grant.tokenDigest, replay.endpoint, replay.replayVerifier],
      );
      const registered = await host.queryInTransaction(
        unit,
        `SELECT 1 FROM occ.gateway_runtime_audit_replay_verifiers
         WHERE (namespace_id, agent_id, revision_id, runtime_source, token_digest, endpoint, replay_verifier)
           = ($1, $2, $3, $4, $5, $6, $7)
         FOR KEY SHARE`,
        [...scope, grant.tokenDigest, replay.endpoint, replay.replayVerifier],
      );
      if (registered.rows.length !== 1) {
        throw new ResourceConflictError(
          "The runtime audit replay verifier conflicts with its credential.",
        );
      }
    });
  }

  /** Revoke the revision's grant whatever its token: the caller has stopped its Gateway. */
  async function removeGatewayRuntimeGrant(grant: GatewayRuntimeAuditGrant): Promise<void> {
    await host.transactReadCommitted(async (unit) => {
      await bound(unit);
      // Match register/append lock order so concurrent revocations and appends cannot deadlock.
      await host.queryInTransaction(
        unit,
        `SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
        [grant.namespaceId, grant.agentId],
      );
      await host.queryInTransaction(
        unit,
        `DELETE FROM occ.gateway_runtime_audit_grants
         WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)`,
        [grant.namespaceId, grant.agentId, grant.agentRevisionId, grant.runtimeSource],
      );
    });
  }

  async function hasGatewayRuntimeGrant(grant: GatewayRuntimeAuditGrant): Promise<boolean> {
    const grants = await host.readStatement(
      `SELECT 1 FROM occ.gateway_runtime_audit_grants
       WHERE (namespace_id, agent_id, revision_id, runtime_source) = ($1, $2, $3, $4)`,
      [grant.namespaceId, grant.agentId, grant.agentRevisionId, grant.runtimeSource],
    );
    return grants.length > 0;
  }

  /** Returns false when no binding exists afterwards: the revision has no Gateway grant. */
  async function bindSandboxRuntimeAudit(
    revision: { readonly namespaceId: string; readonly agentId: string; readonly id: string },
    sandboxId: string,
  ): Promise<boolean> {
    assertSandboxUuid(sandboxId);
    const binding = [revision.namespaceId, revision.agentId, revision.id, sandboxId];
    // Execution-cluster Gateways have no grant for the control-cluster listener.
    return host.transactReadCommitted(async (unit) => {
      await bound(unit);
      // Serialize concurrent binding updates for one Agent and match the global
      // agents -> grants -> bindings lock hierarchy.
      await host.queryInTransaction(
        unit,
        `SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
        [revision.namespaceId, revision.agentId],
      );
      await host.queryInTransaction(
        unit,
        `INSERT INTO occ.sandbox_runtime_audit_bindings (namespace_id, agent_id, revision_id, sandbox_id)
         SELECT namespace_id, agent_id, revision_id, $4 FROM occ.gateway_runtime_audit_grants
         WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3) FOR KEY SHARE
         ON CONFLICT (namespace_id, agent_id, revision_id)
         DO UPDATE SET sandbox_id = EXCLUDED.sandbox_id
           WHERE sandbox_runtime_audit_bindings.sandbox_id <> EXCLUDED.sandbox_id`,
        binding,
      );
      // An unchanged binding updates no row, so check what exists instead of the row count.
      const boundRow = await host.queryInTransaction(
        unit,
        `SELECT FROM occ.sandbox_runtime_audit_bindings
         WHERE (namespace_id, agent_id, revision_id, sandbox_id) = ($1, $2, $3, $4)`,
        binding,
      );
      return boundRow.rows.length === 1;
    });
  }

  async function unbindSandboxRuntimeAudit(revision: {
    readonly namespaceId: string;
    readonly agentId: string;
    readonly id: string;
  }): Promise<void> {
    await host.transactReadCommitted(async (unit) => {
      await bound(unit);
      await host.queryInTransaction(
        unit,
        `SELECT id FROM occ.agents WHERE namespace_id = $1 AND id = $2 FOR NO KEY UPDATE`,
        [revision.namespaceId, revision.agentId],
      );
      await host.queryInTransaction(
        unit,
        `DELETE FROM occ.sandbox_runtime_audit_bindings
         WHERE (namespace_id, agent_id, revision_id) = ($1, $2, $3)`,
        [revision.namespaceId, revision.agentId, revision.id],
      );
    });
  }

  async function appendSandboxRuntimeAudit(
    sandboxId: string,
    build: (
      installationId: string,
      grant: Omit<GatewayRuntimeAuditGrant, "runtimeSource">,
    ) => readonly AuditEvent[],
  ): Promise<boolean> {
    assertSandboxUuid(sandboxId);
    // Returns false, writing nothing, when no active Agent revision owns the Sandbox.
    return host.transactReadCommitted(async (unit) => {
      await bound(unit);
      // Grant replacement and revocation lock the Agent before cascading to
      // the binding. Lock the active Agent first regardless of the query plan.
      const locked = await host.queryInTransaction(
        unit,
        `SELECT namespace_id, id FROM occ.agents
         WHERE (namespace_id, id) = (
           SELECT namespace_id, agent_id FROM occ.sandbox_runtime_audit_bindings WHERE sandbox_id = $1
         ) AND status = 'active'
         FOR SHARE`,
        [sandboxId],
      );
      const agent = decodeQueryRows(locked)[0];
      if (agent === undefined) {
        return false;
      }
      // Recheck the binding within the locked Agent's scope and hold it
      // through COMMIT so a concurrent replacement cannot redirect the batch.
      const result = await host.queryInTransaction(
        unit,
        `SELECT namespace_id, agent_id, revision_id
         FROM occ.sandbox_runtime_audit_bindings
         WHERE sandbox_id = $1 AND (namespace_id, agent_id) = ($2, $3)
         FOR SHARE`,
        [sandboxId, text(agent, "namespace_id"), text(agent, "id")],
      );
      const row = decodeQueryRows(result)[0];
      if (row === undefined) {
        return false;
      }
      const installation = await unit.installations.getInstallation();
      if (installation === undefined) {
        throw new ScopeViolationError("A runtime audit event requires an Installation.");
      }
      const events = build(installation.id, {
        namespaceId: text(row, "namespace_id"),
        agentId: text(row, "agent_id"),
        agentRevisionId: text(row, "revision_id"),
      });
      if (events.length === 0) {
        return true;
      }
      for (const event of events) {
        if (event.installationId !== installation.id) {
          throw new ScopeViolationError(
            "The resource does not belong to the server-owned Installation.",
          );
        }
        if (event.resource.namespaceId !== event.namespaceId) {
          throw new ScopeViolationError("The audit event and resource scopes do not match.");
        }
      }
      await host.appendAuditRowsInTransaction(unit, events);
      return true;
    });
  }

  async function appendGatewayRuntimeAudit(
    tokenDigest: string,
    build: (installationId: string, grant: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<boolean> {
    return (
      (await withGatewayRuntimeAuditGrant(tokenDigest, async (unit, installationId, grant) => {
        await host.appendRuntimeAuditRowInTransaction(unit, build(installationId, grant));
        return true;
      })) === true
    );
  }

  async function gatewayRuntimeCapturePolicy(
    tokenDigest: string,
    source: string | undefined,
  ): Promise<EffectiveCapturePolicy | undefined> {
    // Poll-only read: resolve grant, active Agent, Installation, and effective capture
    // policy in one lock-free MVCC snapshot query instead of a FOR SHARE transaction.
    const rows = await host.readStatement(
      `SELECT credential.runtime_source,
              installation.id AS installation_id,
              installation_policy.version,
              installation_policy.enabled,
              installation_policy.allow_namespace_override,
              installation_policy.allow_audit_deletion,
              installation_policy.content_retention_days,
              installation_policy.max_item_bytes,
              installation_policy.capacity_bytes,
              namespace_policy.version AS namespace_version,
              namespace_policy.enabled AS namespace_enabled
       FROM occ.gateway_runtime_audit_grants AS credential
       JOIN occ.agent_revisions AS revision
         ON (revision.namespace_id, revision.agent_id, revision.id) =
            (credential.namespace_id, credential.agent_id, credential.revision_id)
       JOIN occ.agents AS agent
         ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
       LEFT JOIN occ.installation AS installation
         ON true
       LEFT JOIN occ.installation_audit_capture_policy AS installation_policy
         ON installation_policy.installation_id = installation.id
       LEFT JOIN occ.namespace_audit_capture_policy AS namespace_policy
         ON namespace_policy.installation_id = installation.id
        AND namespace_policy.namespace_id = credential.namespace_id
        AND installation_policy.allow_namespace_override
       WHERE credential.token_digest = $1
         AND agent.status = 'active'
         AND revision.admitted_spec #>> '{harness,id}' = credential.runtime_source`,
      [tokenDigest],
    );
    if (rows.length > 1) {
      throw new DependencyUnavailableError("The platform Installation is ambiguous.");
    }
    const row = rows[0];
    if (row === undefined) {
      return undefined;
    }
    if (typeof row.installation_id !== "string" || row.installation_id.length === 0) {
      throw new ScopeViolationError("A runtime audit event requires an Installation.");
    }
    if (source !== text(row, "runtime_source")) {
      return undefined;
    }
    return effectiveCapturePolicyFromRow(row);
  }

  async function reportGatewayRuntimeCaptureGap(
    tokenDigest: string,
    validate: (
      grant: GatewayRuntimeAuditGrant,
      installationId: string,
    ) => {
      batchId: string;
      occurredAt: string;
      count: number;
      disposition: "lost" | "unconfirmed";
      affectedEventId?: string;
    },
  ): Promise<boolean> {
    const accepted = await withGatewayRuntimeAuditGrant(
      tokenDigest,
      async (unit, installationId, grant) => {
        const batch = validate(grant, installationId);
        const digest = createHash("sha256")
          .update(
            JSON.stringify([
              "runtime-content-gap",
              installationId,
              grant.agentRevisionId,
              grant.runtimeSource,
              batch.batchId,
            ]),
          )
          .digest("hex");
        const variant = ((Number.parseInt(digest[16]!, 16) & 3) | 8).toString(16);
        const id = `aud_${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
        await host.queryInTransaction(
          unit,
          "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
          [id],
        );
        const prior = await host.queryInTransaction(
          unit,
          "SELECT id FROM occ.audit_events WHERE id=$1",
          [id],
        );
        const event = new AuditEventFactory({
          clock: () => batch.occurredAt,
          idGenerator: () => id,
        }).create({
          installationId,
          actor: { unresolved: true },
          kind: "runtime_activity",
          source: grant.runtimeSource,
          schemaVersion: 2,
          resource: { kind: "installation", id: installationId },
          action: "audit.collection_gap.observed",
          outcome: "failure",
          details: {
            affectedSource: grant.runtimeSource,
            agentRevisionId: grant.agentRevisionId,
            batchId: batch.batchId,
            ...(batch.disposition === "lost"
              ? { lostContentItemCount: batch.count }
              : { unconfirmedContentItemCount: batch.count }),
            ...(batch.affectedEventId ? { affectedEventId: batch.affectedEventId } : {}),
            countAccuracy: batch.disposition === "lost" ? "exact" : "unknown",
            coverage: "partial",
            firstObservedAt: batch.occurredAt,
            lastObservedAt: batch.occurredAt,
            reasonCode: "AUDIT_RUNTIME_CONTENT_GAP",
          },
        });
        await host.appendRuntimeAuditRowInTransaction(unit, event);
        return {
          count: batch.count,
          disposition: batch.disposition,
          inserted: decodeQueryRows(prior).length === 0,
        };
      },
    );
    if (accepted === undefined) {
      return false;
    }
    if (accepted.inserted) {
      host.auditDelivery.recordPersistedContentOutcome(
        "AUDIT_RUNTIME_CONTENT_GAP",
        accepted.count,
        accepted.disposition,
      );
    }
    return true;
  }

  async function appendGatewayRuntimeCapture(
    tokenDigest: string,
    secret: AuditContentSecret,
    build: (
      installationId: string,
      grant: GatewayRuntimeAuditGrant,
    ) => { event: AuditEvent; version: string; items: readonly CaptureItem[] },
  ): Promise<boolean> {
    const authorized = await withGatewayRuntimeAuditGrant(
      tokenDigest,
      async (unit, installationId, grant) => {
        const observation = build(installationId, grant);
        const selected = auditPolicy(unit);
        const installation = await selected.installation(installationId);
        const namespace = installation.policy.allowNamespaceOverride
          ? await selected.namespace(installationId, grant.namespaceId)
          : undefined;
        return { ...observation, policy: effectiveCapturePolicy(installation, namespace) };
      },
    );
    if (!authorized) {
      return false;
    }
    if (authorized.policy.version !== authorized.version) {
      const cipher = auditContentCipher(secret);
      const scope = {
        installationId: authorized.event.installationId,
        namespaceId: authorized.event.namespaceId!,
        agentId: authorized.event.resource.id,
        eventId: authorized.event.id,
      };
      const replayRefs = authorized.items.map((item, ordinal) =>
        item.value === undefined || item.available === false
          ? null
          : cipher.runtimeReference(scope, item.kind, authorized.version, ordinal, item),
      );
      host.auditDelivery.enqueue(
        {
          ...authorized.event,
          content: authorized.items.map((item) => ({
            kind: item.kind,
            status: "unavailable" as const,
            capturePolicyVersion: authorized.version,
          })),
        },
        undefined,
        replayRefs,
      );
    } else {
      host.captureObserver.observeWithPolicy(
        authorized.event,
        authorized.items,
        secret,
        authorized.policy,
        true,
      );
    }
    return true;
  }

  async function appendGatewayRuntimeAuditReplay(
    tokenDigest: string,
    senderSource: string | undefined,
    replay: GatewayRuntimeReplayScope,
    verify: () => boolean,
    build: (installationId: string, original: GatewayRuntimeAuditGrant) => AuditEvent,
  ): Promise<"saved" | "unauthenticated" | "forbidden"> {
    return host.transactReadCommitted(async (unit) => {
      await bound(unit);
      if (!(await lockGatewayRuntimeAuditAgent(unit, tokenDigest))) {
        return "unauthenticated";
      }
      // Keep the current credential locked through COMMIT. Its holder can relay
      // records only for the same Agent and the same registered destination.
      const senderResult = await host.queryInTransaction(
        unit,
        `SELECT credential.namespace_id, credential.agent_id, credential.runtime_source, sender.endpoint
         FROM occ.gateway_runtime_audit_grants AS credential
         JOIN occ.gateway_runtime_audit_replay_verifiers AS sender ON sender.token_digest = credential.token_digest
         JOIN occ.agent_revisions AS revision ON (revision.namespace_id, revision.agent_id, revision.id) =
           (credential.namespace_id, credential.agent_id, credential.revision_id)
         JOIN occ.agents AS agent ON (agent.namespace_id, agent.id) = (revision.namespace_id, revision.agent_id)
         WHERE credential.token_digest = $1 AND agent.status = 'active'
           AND revision.admitted_spec #>> '{harness,id}' = credential.runtime_source
         FOR SHARE OF agent FOR KEY SHARE OF credential, sender`,
        [tokenDigest],
      );
      const sender = decodeQueryRows(senderResult)[0];
      if (sender === undefined) {
        return "unauthenticated";
      }
      if (
        senderSource !== text(sender, "runtime_source") ||
        replay.endpoint !== text(sender, "endpoint")
      ) {
        return "forbidden";
      }
      const originalResult = await host.queryInTransaction(
        unit,
        `SELECT namespace_id, agent_id, revision_id, runtime_source
         FROM occ.gateway_runtime_audit_replay_verifiers
         WHERE (replay_verifier, namespace_id, agent_id, revision_id, runtime_source, endpoint)
           = ($1, $2, $3, $4, $5, $6)
         FOR KEY SHARE`,
        [
          replay.verifier,
          text(sender, "namespace_id"),
          text(sender, "agent_id"),
          replay.revisionId,
          replay.source,
          replay.endpoint,
        ],
      );
      const original = decodeQueryRows(originalResult)[0];
      if (original === undefined || !verify()) {
        return "forbidden";
      }
      await appendRuntimeAuditEvidence(unit, original, build);
      return "saved";
    });
  }

  return {
    registerGatewayRuntimeGrant,
    removeGatewayRuntimeGrant,
    hasGatewayRuntimeGrant,
    bindSandboxRuntimeAudit,
    unbindSandboxRuntimeAudit,
    appendSandboxRuntimeAudit,
    appendGatewayRuntimeAudit,
    gatewayRuntimeCapturePolicy,
    reportGatewayRuntimeCaptureGap,
    appendGatewayRuntimeCapture,
    appendGatewayRuntimeAuditReplay,
  };
}
