import { randomUUID } from "node:crypto";
import type { AuditEvent } from "@openclaw-enterprise/contracts";

export interface AuditDeliveryHealth {
  readonly state: "healthy" | "delayed" | "gap";
  readonly queuedEvents: number;
  readonly queuedBytes: number;
  readonly failedDeliveries: number;
  readonly lostEvents: number;
  readonly firstFailureAt?: string;
  readonly lastFailureAt?: string;
  readonly reasonCode?: string;
}

export interface BackgroundAuditDeliveryOptions {
  readonly write: (event: AuditEvent) => Promise<void>;
  readonly report?: (health: AuditDeliveryHealth) => void;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  readonly maxAttempts?: number;
  readonly retryDelayMs?: number;
}

interface PendingEvent {
  readonly event: AuditEvent;
  readonly bytes: number;
  attempts: number;
  readonly gapCount?: number;
}

/** A bounded, process-local metadata queue. It never retries the operation that emitted an event. */
export class BackgroundAuditDelivery {
  private readonly pending: PendingEvent[] = [];
  private bytes = 0;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failedDeliveries = 0;
  private lostEvents = 0;
  private reportedLostEvents = 0;
  private gapQueued = false;
  private closed = false;
  private firstFailureAt: string | undefined;
  private lastFailureAt: string | undefined;
  private reasonCode: string | undefined;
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
      this.failure("AUDIT_EVENT_INVALID", true);
      return;
    }
    if (
      this.closed ||
      this.pending.length >= this.maxEvents ||
      bytes > this.maxBytes - this.bytes
    ) {
      this.failure("AUDIT_QUEUE_FULL", true);
      return;
    }
    this.pending.push({ event: copy, bytes, attempts: 0 });
    this.bytes += bytes;
    if (!this.running && this.timer === undefined) {
      void this.deliver();
    }
  }

  health(): AuditDeliveryHealth {
    return Object.freeze({
      state: this.lostEvents > 0 ? "gap" : this.reasonCode === undefined ? "healthy" : "delayed",
      queuedEvents: this.pending.length,
      queuedBytes: this.bytes,
      failedDeliveries: this.failedDeliveries,
      lostEvents: this.lostEvents,
      ...(this.firstFailureAt === undefined ? {} : { firstFailureAt: this.firstFailureAt }),
      ...(this.lastFailureAt === undefined ? {} : { lastFailureAt: this.lastFailureAt }),
      ...(this.reasonCode === undefined ? {} : { reasonCode: this.reasonCode }),
    });
  }

  recordLoss(code: string): void {
    this.failure(code, true);
  }

  private failure(code: string, lost: boolean): void {
    const now = new Date().toISOString();
    this.firstFailureAt ??= now;
    this.lastFailureAt = now;
    this.reasonCode = code;
    if (lost) {
      this.lostEvents += 1;
    } else {
      this.failedDeliveries += 1;
    }
    try {
      this.options.report?.(this.health());
    } catch {
      // Health reporting is independent of the caller and ledger.
    }
  }

  private schedule(delay: number): void {
    if (this.running || this.timer !== undefined || this.pending.length === 0) {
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
    if (item === undefined || this.running) {
      return;
    }
    this.running = true;
    let delay = 0;
    try {
      item.attempts += 1;
      await this.options.write(item.event);
      this.remove(item);
      if (item.gapCount !== undefined) {
        this.reportedLostEvents = Math.max(this.reportedLostEvents, item.gapCount);
        this.gapQueued = false;
      } else {
        this.queueGap(item.event.installationId);
      }
      if (this.lostEvents === 0) {
        this.reasonCode = undefined;
      }
    } catch (error) {
      const code =
        typeof error === "object" &&
        error !== null &&
        "reasonCode" in error &&
        typeof error.reasonCode === "string"
          ? error.reasonCode
          : "AUDIT_WRITER_UNAVAILABLE";
      this.failure(code, false);
      if (item.attempts >= this.maxAttempts) {
        this.remove(item);
        if (item.gapCount === undefined) {
          this.failure(code, true);
        } else {
          this.gapQueued = false;
        }
      } else {
        delay = this.retryDelayMs * 2 ** (item.attempts - 1);
      }
    } finally {
      this.running = false;
      this.schedule(delay);
    }
  }

  private queueGap(installationId: string): void {
    if (this.gapQueued || this.lostEvents <= this.reportedLostEvents || this.closed) {
      return;
    }
    const count = this.lostEvents;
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
        ...(this.firstFailureAt ? { firstObservedAt: this.firstFailureAt } : {}),
        ...(this.lastFailureAt ? { lastObservedAt: this.lastFailureAt } : {}),
        reasonCode: this.reasonCode ?? "AUDIT_DELIVERY_GAP",
        lostEventCount: count - this.reportedLostEvents,
        countAccuracy: "exact",
        coverage: "partial",
      },
    };
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.pending.length >= this.maxEvents || bytes > this.maxBytes - this.bytes) {
      return;
    }
    this.gapQueued = true;
    this.pending.unshift({ event, bytes, attempts: 0, gapCount: count });
    this.bytes += bytes;
  }

  async close(timeoutMs = 1000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.pending.length > 0 && Date.now() < deadline) {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(10, Math.max(1, deadline - Date.now()))),
      );
    }
    this.closed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    while (this.pending.length > (this.running ? 1 : 0)) {
      const item = this.pending.pop()!;
      this.bytes -= item.bytes;
      if (item.gapCount === undefined) {
        this.failure("AUDIT_SHUTDOWN_TIMEOUT", true);
      }
    }
  }

  private remove(item: PendingEvent): void {
    this.pending.shift();
    this.bytes -= item.bytes;
  }
}
