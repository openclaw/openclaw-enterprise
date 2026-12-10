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

async function deliver(options: AuditOtlpWorkerOptions, claim: AuditOtlpClaim) {
  const { collector, outbox, authorize, signal, emit } = options;
  // An expired send intent has an unknown outcome. It may have received a
  // partial acceptance before a crash, so do not replay it automatically.
  const interrupted = claim.items
    .filter((item) => item.sending || item.attempts > MAX_ATTEMPTS)
    .map((item) => item.id);
  const pending = claim.items.filter((item) => item.current && !interrupted.includes(item.id));
  const unconfirmed = interrupted.length;
  const cancelled = { sent: interrupted, unconfirmed };
  if (!pending.length || !(await authorize(claim))) {
    await outbox.settle(claim, cancelled);
    return false;
  }

  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  // A connection failure affects the pending batch. After TLS, only the
  // records that passed the final disclosure checks can be retried.
  let affected = pending.map((item) => item.id);
  const result = await collector.send(async () => {
    const events = await outbox.prepare(claim, affected, () => authorize(claim));
    const projected = events.flatMap((event) => project(claim, event) ?? []);
    affected = projected.map(({ id }) => id);
    if (!affected.length) {
      return undefined;
    }
    const scopeLogs = [{ scope, logRecords: projected.map(({ record }) => record) }];
    return {
      count: affected.length,
      body: JSON.stringify({ resourceLogs: [{ resource, scopeLogs }] }),
    };
  }, timeout);

  const sent = [...affected, ...interrupted];
  const settlement = match(result)
    .with({ status: "cancelled" }, () => cancelled)
    .with({ status: "accepted" }, () => ({ sent, accepted: true, unconfirmed }))
    .with({ status: "rejected" }, ({ reason, count }) => ({
      sent,
      failed: true,
      rejected: reason === "permanent" ? affected.length : count,
      unconfirmed: unconfirmed + (reason === "unconfirmed" ? affected.length : 0),
    }))
    .with({ status: "retry" }, ({ ambiguous, delayMs }) => {
      const retriable = pending.filter(
        (item) => item.attempts < MAX_ATTEMPTS && affected.includes(item.id),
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
        rejected: ambiguous ? 0 : affected.length - retriable.length,
        unconfirmed: unconfirmed + (ambiguous ? affected.length : 0),
      };
    })
    .exhaustive();

  await outbox.settle(claim, settlement);
  if (result.status === "rejected") {
    emit({ event: "audit.otlp_health", code: REJECTION_CODES[result.reason] });
  }
  if (result.status === "accepted" && result.warning) {
    emit({ event: "audit.otlp_health", code: "AUDIT_OTLP_COLLECTOR_WARNING" });
  }
  return result.status === "accepted";
}

export async function runAuditOtlp(options: AuditOtlpWorkerOptions): Promise<void> {
  const { outbox, signal, emit } = options;
  let reportAt = 0;
  while (!signal.aborted) {
    try {
      const claim = await outbox.claim();
      const accepted = claim && (await deliver(options, claim));
      if (Date.now() >= reportAt) {
        emit({ event: "audit.otlp_health", ...(await outbox.health()) });
        reportAt = Date.now() + 10_000;
      }
      if (accepted) {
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
