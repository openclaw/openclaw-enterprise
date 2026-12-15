import { setTimeout as delay } from "node:timers/promises";
import { match } from "ts-pattern";
import { Check } from "typebox/value";
import {
  AGENT_AUDIT_ACTIONS,
  AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  AGENT_LIFECYCLE_AUDIT_ACTIONS,
  CONTROLLER_WORK_AUDIT_ACTIONS,
  RUNTIME_AUDIT_ACTIONS,
  AgentId,
  AuditId,
  InstallationId,
  NamespaceId,
  RevisionId,
} from "@openclaw-enterprise/contracts";
import type {
  AuditOtlpClaim,
  AuditOtlpEvent,
  AuditOtlpSettlement,
  PostgresPlatformState,
} from "@openclaw-enterprise/occ";

import type { AuditOtlpCollector } from "./audit-otlp-collector.ts";

const MAX_ATTEMPTS = 8;
const ACTIONS = new Set<string>([
  ...AGENT_AUDIT_ACTIONS,
  ...AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  ...AGENT_LIFECYCLE_AUDIT_ACTIONS.agent,
  ...AGENT_LIFECYCLE_AUDIT_ACTIONS.revision,
  AGENT_LIFECYCLE_AUDIT_ACTIONS.provisioningFailure,
  ...Object.values(CONTROLLER_WORK_AUDIT_ACTIONS),
  "reconcile",
  ...RUNTIME_AUDIT_ACTIONS,
]);
const REJECTION_CODES = {
  permanent: "AUDIT_OTLP_PERMANENT_REJECTION",
  partial: "AUDIT_OTLP_PARTIAL_REJECTION",
  unconfirmed: "AUDIT_OTLP_RESPONSE_UNCONFIRMED",
} as const;
const KINDS = new Set(["mutation", "access", "authorization_denial", "runtime_activity"]);
const OUTCOMES = new Set(["success", "denied", "failure"]);
const resource = { attributes: [attribute("service.name", "occ-audit")] };
const scope = { name: "occ.audit", version: "1" };

function attribute(key: string, stringValue: string) {
  return { key, value: { stringValue } };
}

function project(claim: AuditOtlpClaim, event: AuditOtlpEvent) {
  const timestamp = event.occurredAt.valueOf();
  if (
    !ACTIONS.has(event.action) ||
    !KINDS.has(event.kind) ||
    !OUTCOMES.has(event.outcome) ||
    !Check(AuditId, event.id) ||
    !Check(InstallationId, claim.installationId) ||
    !Check(NamespaceId, claim.namespaceId) ||
    !Check(AgentId, claim.agentId) ||
    !(
      (event.resourceKind === "agent" && event.resourceId === claim.agentId) ||
      (event.resourceKind === "agent_revision" && Check(RevisionId, event.resourceId))
    ) ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0 ||
    timestamp > 18_446_744_073_709
  ) {
    return undefined;
  }
  return {
    id: event.id,
    record: {
      timeUnixNano: String(BigInt(timestamp) * 1_000_000n),
      eventName: "occ.audit.metadata",
      attributes: [
        attribute("audit.event.id", event.id),
        attribute("audit.action", event.action),
        attribute("audit.kind", event.kind),
        attribute("audit.outcome", event.outcome),
        attribute("occ.installation.id", claim.installationId),
        attribute("occ.namespace.id", claim.namespaceId),
        attribute("occ.agent.id", claim.agentId),
        attribute("occ.resource.kind", event.resourceKind),
        attribute("occ.resource.id", event.resourceId),
      ],
    },
  };
}

interface AuditOtlpWorkerOptions {
  readonly outbox: ReturnType<PostgresPlatformState["auditOtlpOutbox"]>;
  readonly collector: AuditOtlpCollector;
  readonly authorize: (claim: AuditOtlpClaim) => Promise<boolean>;
  readonly emit: (event: Readonly<Record<string, unknown>>) => void;
  readonly signal: AbortSignal;
}

type DeliveryPace = "continue" | "backoff";

async function deliver(
  options: AuditOtlpWorkerOptions,
  claim: AuditOtlpClaim,
): Promise<DeliveryPace> {
  const { collector, outbox, authorize, signal, emit } = options;
  // An expired send intent has an unknown outcome. It may have received a
  // partial acceptance before a crash, so do not replay it automatically.
  const interrupted = claim.items
    .filter((item) => item.sending || item.attempts > MAX_ATTEMPTS)
    .map((item) => item.id);
  const interruptedSet = new Set(interrupted);
  const pending = claim.items.filter(
    (item) => item.current && ACTIONS.has(item.action) && !interruptedSet.has(item.id),
  );
  const unconfirmed = interrupted.length;
  const cancelled: AuditOtlpSettlement = { sent: interrupted, unconfirmed };
  if (!pending.length || !(await authorize(claim))) {
    await outbox.settle(claim, cancelled);
    return "continue";
  }

  const pendingIds = pending.map((item) => item.id);
  const result = await collector.send(async () => {
    const prepared = await outbox.prepare(
      claim,
      pendingIds,
      () => authorize(claim),
      (events) => {
        const projected = events.flatMap((event) => project(claim, event) ?? []);
        if (projected.length === 0) {
          return undefined;
        }
        const scopeLogs = [{ scope, logRecords: projected.map(({ record }) => record) }];
        return {
          ids: projected.map(({ id }) => id),
          payload: {
            count: projected.length,
            body: JSON.stringify({ resourceLogs: [{ resource, scopeLogs }] }),
          },
        };
      },
    );
    if (prepared.status !== "ready") {
      return prepared;
    }
    return {
      status: "ready",
      body: prepared.payload.body,
      count: prepared.payload.count,
      ids: prepared.ids,
      ...(prepared.skippedIds?.length ? { skippedIds: prepared.skippedIds } : {}),
    };
  }, signal);

  if (result.status === "deferred") {
    const releaseIds = result.ids ? [...result.ids, ...(result.skippedIds ?? [])] : pendingIds;
    // Commit unlocked releases first so a timeout on one row cannot strand its siblings.
    await outbox.release(claim, releaseIds);
    if (result.ids) {
      try {
        // A pending revocation can roll back. Wait only for send intents we still own.
        await outbox.release(claim, result.ids, true);
      } catch (error) {
        // A timeout rolls back the whole batch, even rows unlocked during the wait.
        await outbox.release(claim, result.ids);
        throw error;
      }
    }
    // Exclude deferred rows explicitly and skip locked rows when settling any leftover
    // interrupted/ineligible rows from the same claim, so an open operator revocation
    // that kept a pending row locked during release() can never cause settle() to delete it.
    if (interrupted.length > 0 || claim.items.length > releaseIds.length) {
      await outbox.settle(claim, { ...cancelled, exclude: releaseIds, skipLocked: true });
    }
    return "backoff";
  }

  const skippedIds = result.status === "cancelled" ? [] : (result.skippedIds ?? []);
  const exclude = skippedIds.length > 0 ? { exclude: skippedIds } : {};
  const affectedIds = result.status === "cancelled" ? [] : (result.ids ?? pendingIds);
  const affectedSet = new Set(affectedIds);
  const sent = [...affectedIds, ...interrupted];
  const settlement: AuditOtlpSettlement = match(result)
    .with({ status: "cancelled" }, () => cancelled)
    .with({ status: "accepted" }, () => ({ sent, accepted: true, unconfirmed, ...exclude }))
    .with({ status: "rejected" }, ({ reason, count }) => ({
      sent,
      failed: true,
      rejected: reason === "permanent" ? affectedIds.length : count,
      unconfirmed: unconfirmed + (reason === "unconfirmed" ? affectedIds.length : 0),
      ...exclude,
    }))
    .with({ status: "retry" }, ({ ambiguous, delayMs }) => {
      const retriable = pending.filter(
        (item) => item.attempts < MAX_ATTEMPTS && affectedSet.has(item.id),
      );
      const attempt = Math.max(...retriable.map((item) => item.attempts), 1);
      const backoff = Math.round(
        Math.min(300_000, 1_000 * 2 ** attempt) * (0.5 + Math.random() * 0.5),
      );
      return {
        sent,
        retry: retriable.map((item) => item.id),
        retryDelayMs: backoff,
        receiverDelayMs: delayMs ?? 0,
        failed: true,
        rejected: ambiguous ? 0 : affectedIds.length - retriable.length,
        unconfirmed: unconfirmed + (ambiguous ? affectedIds.length : 0),
        ...exclude,
      };
    })
    .exhaustive();

  await outbox.settle(claim, settlement);
  if (skippedIds.length > 0) {
    await outbox.release(claim, skippedIds);
  }
  if (result.status === "rejected") {
    emit({ event: "audit.otlp_health", code: REJECTION_CODES[result.reason] });
  }
  if (result.status === "accepted" && result.warning) {
    emit({ event: "audit.otlp_health", code: "AUDIT_OTLP_COLLECTOR_WARNING" });
  }
  return result.status === "accepted" || result.status === "cancelled" ? "continue" : "backoff";
}

export async function runAuditOtlp(options: AuditOtlpWorkerOptions): Promise<void> {
  const { outbox, signal, emit } = options;
  let reportAt = 0;
  while (!signal.aborted) {
    try {
      const { claim, drainedRevoked } = await outbox.claim(signal);
      const pace = claim ? await deliver(options, claim) : undefined;
      if (!signal.aborted && Date.now() >= reportAt) {
        emit({ event: "audit.otlp_health", ...(await outbox.health(signal)) });
        reportAt = Date.now() + 10_000;
      }
      if (drainedRevoked || pace === "continue") {
        continue;
      }
    } catch {
      if (!signal.aborted) {
        emit({ event: "audit.otlp_health", code: "AUDIT_OTLP_WORKER_UNAVAILABLE" });
      }
    }
    await delay(1_000, undefined, { signal }).catch(() => {});
  }
}
