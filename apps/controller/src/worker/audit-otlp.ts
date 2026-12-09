import { setTimeout as delay } from "node:timers/promises";
import {
  AGENT_AUDIT_ACTIONS,
  AGENT_HTTP_CHAT_AUDIT_ACTIONS,
  AGENT_LIFECYCLE_AUDIT_ACTIONS,
  CONTROLLER_WORK_AUDIT_ACTIONS,
  RUNTIME_AUDIT_ACTIONS,
} from "@openclaw-enterprise/contracts";
import type { AuditOtlpClaim, AuditOtlpEvent, AuditOtlpOutbox } from "@openclaw-enterprise/occ";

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
  "agent.deletion.completed",
]);
const REJECTION_CODES = {
  permanent: "AUDIT_OTLP_PERMANENT_REJECTION",
  partial: "AUDIT_OTLP_PARTIAL_REJECTION",
  unconfirmed: "AUDIT_OTLP_RESPONSE_UNCONFIRMED",
} as const;
const KINDS = new Set(["mutation", "access", "authorization_denial", "runtime_activity"]);
const OUTCOMES = new Set(["success", "denied", "failure"]);
const SCOPED_ID =
  /^(?:ins|ns|agt|rev|aud)_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function project(claim: AuditOtlpClaim, event: AuditOtlpEvent) {
  if (!ACTIONS.has(event.action) || !KINDS.has(event.kind) || !OUTCOMES.has(event.outcome)) {
    return undefined;
  }
  const attributes = {
    "audit.event.id": event.id,
    "audit.action": event.action,
    "audit.kind": event.kind,
    "audit.outcome": event.outcome,
    "occ.installation.id": claim.installationId,
    "occ.namespace.id": claim.namespaceId,
    "occ.agent.id": claim.agentId,
    "occ.resource.kind": event.resourceKind,
    "occ.resource.id": event.resourceId,
  };
  if (
    ![event.id, claim.installationId, claim.namespaceId, claim.agentId, event.resourceId].every(
      (id) => SCOPED_ID.test(id),
    ) ||
    !["agent", "agent_revision"].includes(event.resourceKind)
  ) {
    return undefined;
  }
  const timestamp = event.occurredAt.valueOf();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > 18_446_744_073_709) {
    return undefined;
  }
  return {
    timeUnixNano: String(BigInt(timestamp) * 1_000_000n),
    eventName: "occ.audit.metadata",
    attributes: Object.entries(attributes).map(([key, stringValue]) => ({
      key,
      value: { stringValue },
    })),
  };
}

interface AuditOtlpWorkerOptions {
  readonly outbox: AuditOtlpOutbox;
  readonly collector: AuditOtlpCollector;
  readonly authorize: (claim: AuditOtlpClaim) => Promise<boolean>;
  readonly prepare: (claim: AuditOtlpClaim, ids: readonly string[]) => Promise<AuditOtlpEvent[]>;
  readonly emit: (event: Readonly<Record<string, unknown>>) => void;
  readonly signal: AbortSignal;
}

async function deliver(options: AuditOtlpWorkerOptions, claim: AuditOtlpClaim) {
  const { collector, outbox, authorize, prepare, signal } = options;
  // An expired send intent has an unknown outcome. It may have received a
  // partial acceptance before a crash, so do not replay it automatically.
  const interrupted = claim.items.filter((item) => item.sending || item.attempts > MAX_ATTEMPTS);
  const pending = claim.items.filter((item) => item.current && !interrupted.includes(item));
  const unconfirmed = interrupted.length;
  const interruptedIds = interrupted.map((item) => item.id);
  if (pending.length === 0 || !(await authorize(claim))) {
    await outbox.settle(claim, { sent: interruptedIds, unconfirmed });
    return;
  }

  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  let sent: string[] = [];
  let prepared = false;
  const result = await collector.send(async () => {
    const projected = (
      await prepare(
        claim,
        pending.map((item) => item.id),
      )
    ).flatMap((event) => {
      const record = project(claim, event);
      return record === undefined ? [] : [{ id: event.id, record }];
    });
    timeout.throwIfAborted();
    prepared = true;
    if (projected.length === 0) {
      return undefined;
    }
    sent = projected.map(({ id }) => id);
    return {
      count: sent.length,
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [{ key: "service.name", value: { stringValue: "occ-audit" } }],
            },
            scopeLogs: [
              {
                scope: { name: "occ.audit", version: "1" },
                logRecords: projected.map(({ record }) => record),
              },
            ],
          },
        ],
      }),
    };
  }, timeout);

  const affected = prepared ? sent : pending.map((item) => item.id);
  const settled = [...affected, ...interruptedIds];
  switch (result.status) {
    case "accepted":
      await outbox.settle(claim, { sent: settled, accepted: true, unconfirmed });
      break;
    case "rejected":
      await outbox.settle(claim, {
        sent: settled,
        failed: true,
        rejected: prepared ? result.count : affected.length,
        unconfirmed: unconfirmed + (result.reason === "unconfirmed" ? affected.length : 0),
      });
      options.emit({ event: "audit.otlp_health", code: REJECTION_CODES[result.reason] });
      break;
    case "retry": {
      const retriable = pending.filter(
        (item) => item.attempts < MAX_ATTEMPTS && affected.includes(item.id),
      );
      const attempt = Math.max(...retriable.map((item) => item.attempts), 1);
      const backoff = Math.round(
        Math.min(300_000, 1_000 * 2 ** attempt) * (0.5 + Math.random() * 0.5),
      );
      await outbox.settle(claim, {
        sent: settled,
        retry: retriable.map((item) => item.id),
        retryDelayMs: Math.max(backoff, result.delayMs ?? 0),
        failed: true,
        rejected: result.ambiguous ? 0 : affected.length - retriable.length,
        unconfirmed: unconfirmed + (result.ambiguous ? affected.length : 0),
      });
      break;
    }
    case "cancelled":
      await outbox.settle(claim, { sent: interruptedIds, unconfirmed });
      break;
  }
}

export async function runAuditOtlp(options: AuditOtlpWorkerOptions): Promise<void> {
  const { outbox, signal, emit } = options;
  let reportAt = 0;
  while (!signal.aborted) {
    try {
      const claim = await outbox.claim();
      if (claim !== undefined) {
        await deliver(options, claim);
      }
      if (Date.now() >= reportAt) {
        emit({ event: "audit.otlp_health", ...(await outbox.health()) });
        reportAt = Date.now() + 10_000;
      }
    } catch {
      if (!signal.aborted) {
        emit({ event: "audit.otlp_health", code: "AUDIT_OTLP_WORKER_UNAVAILABLE" });
      }
    }
    await delay(1_000, undefined, { signal }).catch(() => {});
  }
}
