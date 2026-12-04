import { randomUUID } from "node:crypto";
import type { AuditEvent } from "@openclaw-enterprise/contracts";

export interface AuditDeliveryHealth {
  readonly state: "healthy" | "delayed" | "gap";
  readonly queuedEvents: number;
  readonly queuedBytes: number;
  readonly failedDeliveries: number;
  /** Confirmed drops, such as queue overflow or a definitely rejected write. */
  readonly lostEvents: number;
  /** A write may have committed, but no acknowledgement establishes its outcome. */
  readonly unconfirmedEvents: number;
  readonly firstFailureAt?: string;
  readonly lastFailureAt?: string;
  readonly reasonCode?: string;
}

export class AuditWriteFailure extends Error {
  readonly reasonCode: string;
  readonly outcome: "rejected" | "unconfirmed";
  constructor(reasonCode: string, outcome: "rejected" | "unconfirmed") {
    super(reasonCode);
    this.reasonCode = reasonCode;
    this.outcome = outcome;
  }
}

export interface BackgroundAuditDeliveryOptions {
  readonly write: (event: AuditEvent, signal: AbortSignal) => Promise<void>;
  readonly report?: (health: AuditDeliveryHealth) => void;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

interface Incident {
  first: string;
  last: string;
  reasons: Set<string>;
  lost: number;
  unconfirmed: number;
}
interface PendingEvent {
  readonly event: AuditEvent;
  readonly bytes: number;
  attempts: number;
  uncertain: boolean;
  readonly gap?: Incident;
}

/** Bounded process-local delivery. Retrying evidence never repeats the operation. */
export class BackgroundAuditDelivery {
  private readonly pending: PendingEvent[] = [];
  private bytes = 0;
  private active: AbortController | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failedDeliveries = 0;
  private lostEvents = 0;
  private unconfirmedEvents = 0;
  private incident: Incident | undefined;
  private gapQueued = false;
  private retryGap: PendingEvent | undefined;
  private gapRetryAt = 0;
  private gapTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;
  private reasonCode: string | undefined;
  private reportedState: string | undefined;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;

  private readonly options: BackgroundAuditDeliveryOptions;

  constructor(options: BackgroundAuditDeliveryOptions) {
    this.options = options;
    this.maxEvents = options.maxEvents ?? 1024;
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 250;
    for (const value of [this.maxEvents, this.maxBytes, this.maxAttempts, this.retryDelayMs]) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError("Audit delivery limits must be positive integers.");
      }
    }
  }

  enqueue(event: AuditEvent): void {
    let bytes: number;
    let copy: AuditEvent;
    try {
      const encoded = JSON.stringify(event);
      bytes = Buffer.byteLength(encoded);
      copy = JSON.parse(encoded) as AuditEvent;
    } catch {
      this.failure("AUDIT_EVENT_INVALID", "lost");
      return;
    }
    if (
      this.closed ||
      this.pending.length >= this.maxEvents ||
      bytes > this.maxBytes - this.bytes
    ) {
      this.failure("AUDIT_QUEUE_FULL", "lost");
      return;
    }
    this.pending.push({ event: copy, bytes, attempts: 0, uncertain: false });
    this.bytes += bytes;
    if (!this.active && !this.timer) {
      void this.deliver();
    }
  }

  health(): AuditDeliveryHealth {
    return Object.freeze({
      state:
        this.lostEvents || this.unconfirmedEvents ? "gap" : this.reasonCode ? "delayed" : "healthy",
      queuedEvents: this.pending.length + (this.retryGap ? 1 : 0),
      queuedBytes: this.bytes + (this.retryGap?.bytes ?? 0),
      failedDeliveries: this.failedDeliveries,
      lostEvents: this.lostEvents,
      unconfirmedEvents: this.unconfirmedEvents,
      ...(this.incident
        ? { firstFailureAt: this.incident.first, lastFailureAt: this.incident.last }
        : {}),
      ...(this.reasonCode ? { reasonCode: this.reasonCode } : {}),
    });
  }

  recordLoss(code: string): void {
    this.failure(code, "lost");
  }

  recordFailure(code: string): void {
    this.failure(code, "failed");
  }

  recordUnconfirmed(code: string): void {
    this.failure(code, "unconfirmed");
  }

  private failure(code: string, disposition: "failed" | "lost" | "unconfirmed"): void {
    const now = new Date().toISOString();
    const reason = /^AUDIT_[A-Z0-9_]{1,58}$/.test(code) ? code : "AUDIT_WRITER_UNAVAILABLE";
    this.incident ??= { first: now, last: now, reasons: new Set(), lost: 0, unconfirmed: 0 };
    this.incident.last = now;
    this.incident.reasons.add(reason);
    this.reasonCode = reason;
    if (disposition === "failed") {
      this.failedDeliveries++;
    }
    if (disposition === "lost") {
      this.lostEvents++;
      this.incident.lost++;
    }
    if (disposition === "unconfirmed") {
      this.unconfirmedEvents++;
      this.incident.unconfirmed++;
    }
    const health = this.health();
    const reportKey = `${health.state}:${reason}`;
    if (reportKey !== this.reportedState) {
      this.reportedState = reportKey;
      try {
        this.options.report?.(health);
      } catch {
        /* Reporting cannot affect work. */
      }
    }
  }

  private schedule(delay: number): void {
    if (this.closed || this.active || this.timer || !this.pending.length) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.deliver();
    }, delay);
    this.timer.unref();
  }

  private async deliver(): Promise<void> {
    const item = this.pending[0];
    if (!item || this.active || this.closed) {
      return;
    }
    const controller = new AbortController();
    this.active = controller;
    let delay = 0;
    try {
      item.attempts++;
      await this.options.write(item.event, controller.signal);
      if (this.closed || this.pending[0] !== item) {
        return;
      }
      this.remove(item);
      if (item.gap) {
        this.gapQueued = false;
      }
      this.queueGap(item.event.installationId);
      if (
        this.incident &&
        !this.incident.lost &&
        !this.incident.unconfirmed &&
        !this.pending.length
      ) {
        this.incident = undefined;
      }
      if (!this.incident) {
        this.reasonCode = undefined;
        this.reportedState = undefined;
      }
    } catch (error) {
      if (this.closed || this.pending[0] !== item) {
        return;
      }
      const code =
        error instanceof AuditWriteFailure ? error.reasonCode : "AUDIT_WRITER_UNAVAILABLE";
      item.uncertain ||= !(error instanceof AuditWriteFailure) || error.outcome === "unconfirmed";
      this.failure(code, "failed");
      if (item.gap) {
        this.remove(item);
        this.gapQueued = false;
        // A missing acknowledgement can mean this exact gap already committed.
        // Retry the immutable record on its own clock without delaying healthy rows.
        this.retryGap = item;
        const backoff = Math.min(30_000, this.retryDelayMs * 2 ** Math.min(item.attempts - 1, 20));
        this.gapRetryAt = Date.now() + backoff;
        this.scheduleGapRetry();
      } else if (item.attempts >= this.maxAttempts) {
        this.remove(item);
        this.failure(code, item.uncertain ? "unconfirmed" : "lost");
      } else {
        delay = this.retryDelayMs * 2 ** (item.attempts - 1);
      }
    } finally {
      if (this.active === controller) {
        this.active = undefined;
      }
      this.schedule(delay);
    }
  }

  private scheduleGapRetry(): void {
    if (this.closed || this.gapTimer || !this.retryGap) {
      return;
    }
    this.gapTimer = setTimeout(
      () => {
        this.gapTimer = undefined;
        const retry = this.retryGap;
        if (!retry || this.closed) {
          return;
        }
        this.queueGap(retry.event.installationId);
        this.schedule(0);
      },
      Math.max(1, this.gapRetryAt - Date.now()),
    );
    this.gapTimer.unref();
  }

  private mergeIncident(prior: Incident): void {
    const current = this.incident;
    this.incident = current
      ? {
          first: prior.first < current.first ? prior.first : current.first,
          last: prior.last > current.last ? prior.last : current.last,
          reasons: new Set([...prior.reasons, ...current.reasons]),
          lost: prior.lost + current.lost,
          unconfirmed: prior.unconfirmed + current.unconfirmed,
        }
      : prior;
  }

  private queueGap(installationId: string): void {
    if (this.gapQueued || this.closed) {
      return;
    }
    if (this.retryGap) {
      const retry = this.retryGap;
      if (Date.now() < this.gapRetryAt) {
        this.scheduleGapRetry();
        return;
      }
      if (this.pending.length >= this.maxEvents || retry.bytes > this.maxBytes - this.bytes) {
        this.gapRetryAt = Date.now() + this.retryDelayMs;
        this.scheduleGapRetry();
        return;
      }
      this.retryGap = undefined;
      this.gapQueued = true;
      this.pending.push(retry);
      this.bytes += retry.bytes;
      return;
    }
    const incident = this.incident;
    if (!incident || !(incident.lost || incident.unconfirmed)) {
      return;
    }
    const reasons = [...incident.reasons].sort();
    const event: AuditEvent = {
      id: `aud_${randomUUID()}`,
      occurredAt: new Date().toISOString(),
      installationId,
      schemaVersion: 2,
      source: "occ",
      actorId: "unresolved",
      actor: { unresolved: true },
      kind: "mutation",
      action: "audit.collection_gap.observed",
      resource: { kind: "installation", id: installationId },
      outcome: "failure",
      details: {
        affectedSource: "occ",
        firstObservedAt: incident.first,
        lastObservedAt: incident.last,
        reasonCode: reasons.length === 1 ? reasons[0] : "AUDIT_MULTIPLE_FAILURES",
        reasonCodes: reasons,
        ...(incident.lost ? { lostEventCount: incident.lost } : {}),
        ...(incident.unconfirmed ? { unconfirmedEventCount: incident.unconfirmed } : {}),
        countAccuracy: incident.unconfirmed ? "unknown" : "exact",
        coverage: "partial",
      },
    };
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.pending.length >= this.maxEvents || bytes > this.maxBytes - this.bytes) {
      return;
    }
    this.incident = undefined;
    this.gapQueued = true;
    this.pending.unshift({ event, bytes, attempts: 0, uncertain: false, gap: incident });
    this.bytes += bytes;
  }

  async close(timeoutMs = 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while ((this.pending.length || this.retryGap) && Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now()))),
      );
    }
    this.closed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.gapTimer) {
      clearTimeout(this.gapTimer);
      this.gapTimer = undefined;
    }
    if (this.retryGap?.gap) {
      this.mergeIncident(this.retryGap.gap);
      this.retryGap = undefined;
    }
    const active = this.active;
    const head = active ? this.pending[0] : undefined;
    try {
      active?.abort();
    } catch {
      // Cancellation cannot extend the shutdown deadline.
    }
    while (this.pending.length) {
      const item = this.pending.shift()!;
      this.bytes -= item.bytes;
      if (item.gap) {
        this.mergeIncident(item.gap);
      } else {
        this.failure(
          "AUDIT_SHUTDOWN_TIMEOUT",
          item === head || item.uncertain ? "unconfirmed" : "lost",
        );
      }
    }
    if (head || this.incident) {
      try {
        this.options.report?.(this.health());
      } catch {
        // Reporting cannot extend shutdown.
      }
    }
  }

  private remove(item: PendingEvent): void {
    if (this.pending[0] !== item) {
      return;
    }
    this.pending.shift();
    this.bytes -= item.bytes;
  }
}
