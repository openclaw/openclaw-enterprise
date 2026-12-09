import { randomUUID } from "node:crypto";
import type { AuditEvent } from "@openclaw-enterprise/contracts";
import type { SealedAuditContent } from "./protected-content.ts";

export interface AuditDeliveryHealth {
  readonly state: "healthy" | "delayed" | "gap";
  readonly queuedEvents: number;
  readonly queuedBytes: number;
  readonly oldestQueuedAt: string | null;
  readonly oldestQueuedAgeSeconds: number | null;
  /** Confirmed ordinary deliveries by this process, excluding generated gap records. */
  readonly deliveredEvents: number;
  readonly observedSince: string;
  readonly eventsPerSecond: number | null;
  readonly failedDeliveries: number;
  /** Confirmed drops, such as queue overflow or a definitely rejected write. */
  readonly lostEvents: number;
  /** A write may have committed, but no acknowledgement establishes its outcome. */
  readonly unconfirmedEvents: number;
  readonly lostContentItems: number;
  readonly unconfirmedContentItems: number;
  readonly firstFailureAt?: string;
  readonly lastFailureAt?: string;
  readonly reasonCode?: string;
  readonly lastFailureReasonCode?: string;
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

type DeliveryDisposition = "delivered" | "suppressed" | "lost" | "unconfirmed";

export interface BackgroundAuditDeliveryOptions {
  readonly write: (
    event: AuditEvent,
    signal: AbortSignal,
    content?: readonly SealedAuditContent[],
    replayRefs?: readonly (string | null)[],
  ) => Promise<void | "suppressed">;
  readonly report?: (health: AuditDeliveryHealth) => void;
  /** One terminal disposition per ordinary event; callbacks cannot affect delivery. */
  readonly onDisposition?: (event: AuditEvent, outcome: DeliveryDisposition) => void;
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
  contentLost: number;
  affectedEventId?: string;
}
const opaqueAuditEventId =
  /^aud_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
interface PendingEvent {
  readonly event: AuditEvent;
  readonly bytes: number;
  /** Wall time, reported only as `oldestQueuedAt`. */
  readonly enqueuedAt: number;
  /** Monotonic time for queue age and oldest-item selection; immune to wall-clock steps. */
  readonly enqueuedMonotonic: number;
  readonly content?: readonly SealedAuditContent[];
  readonly replayRefs?: readonly (string | null)[];
  readonly fallbackContentCount?: number;
  readonly fallbackContentCode?: string;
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
  private deliveredEvents = 0;
  private readonly startedAt = Date.now();
  private readonly startedMonotonic = performance.now();
  private lastFailureAt: string | undefined;
  private lastFailureReasonCode: string | undefined;
  private lostEvents = 0;
  private unconfirmedEvents = 0;
  private lostContentItems = 0;
  private unconfirmedContentItems = 0;
  private incident: Incident | undefined;
  private queuedGap: PendingEvent | undefined;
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
    // Eight MiB of plaintext becomes roughly eleven MiB in the sealed envelope.
    this.maxBytes = options.maxBytes ?? 12 * 1024 * 1024;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.retryDelayMs = options.retryDelayMs ?? 250;
    for (const value of [this.maxEvents, this.maxBytes, this.maxAttempts, this.retryDelayMs]) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError("Audit delivery limits must be positive integers.");
      }
    }
  }

  enqueue(
    event: AuditEvent,
    content?: readonly SealedAuditContent[],
    replayRefs?: readonly (string | null)[],
  ): void {
    this.enqueueInternal(event, content, replayRefs);
  }

  private enqueueInternal(
    event: AuditEvent,
    content?: readonly SealedAuditContent[],
    replayRefs?: readonly (string | null)[],
    fallbackContentCount = 0,
    fallbackContentCode?: string,
  ): boolean {
    if (
      replayRefs &&
      (replayRefs.length !== event.content?.length ||
        replayRefs.length > 16 ||
        replayRefs.some(
          (ref) => ref !== null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(ref),
        ))
    ) {
      this.failure("AUDIT_EVENT_INVALID", "lost", 1, event.id);
      this.disposition(event, "lost");
      return false;
    }
    if (content?.length) {
      let estimate = 0;
      let valid = content.length <= 16;
      if (valid) {
        for (const item of content) {
          if (typeof item?.sealed !== "string") {
            valid = false;
            break;
          }
          estimate += item.sealed.length + 1024;
          if (estimate > this.maxBytes - this.bytes) {
            valid = false;
            break;
          }
        }
      }
      if (!valid) {
        return this.contentFallback(event, content.length, "AUDIT_CONTENT_QUEUE_FULL");
      }
    }
    let bytes: number;
    let copy: AuditEvent;
    let sealed: readonly SealedAuditContent[] | undefined;
    try {
      const encodedEvent = JSON.stringify(event);
      bytes = Buffer.byteLength(encodedEvent);
      if (replayRefs) {
        bytes += Buffer.byteLength(JSON.stringify(replayRefs));
      }
      copy = JSON.parse(encodedEvent) as AuditEvent;
      if (content?.length) {
        if (
          content.some((item) => {
            if (
              !("ref" in item.descriptor) ||
              !item.descriptor.ref ||
              !/^[A-Za-z0-9+/]+={0,2}$/u.test(item.sealed)
            ) {
              return true;
            }
            const decoded = Buffer.from(item.sealed, "base64");
            return (
              decoded.length < 28 ||
              decoded.length > 8_388_636 ||
              decoded.toString("base64") !== item.sealed
            );
          })
        ) {
          return this.contentFallback(event, content.length, "AUDIT_CONTENT_INVALID");
        }
        const encodedContent = JSON.stringify(content);
        bytes += Buffer.byteLength(encodedContent);
        sealed = JSON.parse(encodedContent) as SealedAuditContent[];
      }
    } catch {
      if (content?.length) {
        return this.contentFallback(event, content.length, "AUDIT_CONTENT_INVALID");
      } else {
        this.failure("AUDIT_EVENT_INVALID", "lost", 1, event.id);
        this.disposition(event, "lost");
      }
      return false;
    }
    if (
      this.closed ||
      this.pending.length >= this.maxEvents ||
      bytes > this.maxBytes - this.bytes
    ) {
      if (content?.length) {
        return this.contentFallback(event, content.length, "AUDIT_CONTENT_QUEUE_FULL");
      } else {
        this.failure(
          this.closed ? "AUDIT_DELIVERY_CLOSED" : "AUDIT_QUEUE_FULL",
          "lost",
          1,
          event.id,
        );
        this.disposition(event, "lost");
      }
      return false;
    }
    this.pending.push({
      event: copy,
      bytes,
      enqueuedAt: Date.now(),
      enqueuedMonotonic: performance.now(),
      ...(sealed ? { content: sealed } : {}),
      ...(replayRefs ? { replayRefs: [...replayRefs] } : {}),
      ...(fallbackContentCount
        ? {
            fallbackContentCount,
            ...(fallbackContentCode ? { fallbackContentCode } : {}),
          }
        : {}),
      attempts: 0,
      uncertain: false,
    });
    this.bytes += bytes;
    if (!this.active && !this.timer) {
      void this.deliver();
    }
    return true;
  }

  private contentFallback(event: AuditEvent, count: number, code: string): boolean {
    const content =
      event.content && event.content.length <= 16
        ? event.content.map((descriptor) =>
            "ref" in descriptor && descriptor.ref
              ? {
                  kind: descriptor.kind,
                  status: "unavailable" as const,
                  capturePolicyVersion: descriptor.capturePolicyVersion,
                }
              : descriptor,
          )
        : undefined;
    const { content: _original, ...metadata } = event;
    const runtime = (event.source === "openclaw" || event.source === "codex") && !!content?.length;
    const replayRefs = runtime
      ? event.content!.map((descriptor) =>
          "ref" in descriptor && descriptor.ref ? descriptor.ref : null,
        )
      : undefined;
    const accepted = this.enqueueInternal(
      content ? { ...metadata, content } : metadata,
      undefined,
      replayRefs,
      runtime ? count : 0,
      runtime ? code : undefined,
    );
    if (!runtime || !accepted) {
      this.recordContentLoss(code, count);
    }
    return accepted;
  }

  private disposition(event: AuditEvent, outcome: DeliveryDisposition): void {
    if (outcome === "delivered") {
      this.deliveredEvents++;
    }
    try {
      this.options.onDisposition?.(event, outcome);
    } catch {
      /* Diagnostics cannot affect delivery. */
    }
  }

  health(): AuditDeliveryHealth {
    const monotonic = performance.now();
    const elapsed = (monotonic - this.startedMonotonic) / 1000;
    // Ordinary events remain FIFO; the sole queued gap can move anywhere among them on retry.
    const ordinary = this.pending[0]?.gap ? this.pending[1] : this.pending[0];
    let oldest: PendingEvent | undefined;
    for (const candidate of [ordinary, this.queuedGap, this.retryGap]) {
      if (candidate && (!oldest || candidate.enqueuedMonotonic < oldest.enqueuedMonotonic)) {
        oldest = candidate;
      }
    }
    return Object.freeze({
      state:
        this.lostEvents ||
        this.unconfirmedEvents ||
        this.lostContentItems ||
        this.unconfirmedContentItems
          ? "gap"
          : this.reasonCode
            ? "delayed"
            : "healthy",
      queuedEvents: this.pending.length + (this.retryGap ? 1 : 0),
      queuedBytes: this.bytes + (this.retryGap?.bytes ?? 0),
      oldestQueuedAt: oldest ? new Date(oldest.enqueuedAt).toISOString() : null,
      oldestQueuedAgeSeconds: oldest ? (monotonic - oldest.enqueuedMonotonic) / 1000 : null,
      deliveredEvents: this.deliveredEvents,
      observedSince: new Date(this.startedAt).toISOString(),
      eventsPerSecond: elapsed >= 1 ? this.deliveredEvents / elapsed : null,
      failedDeliveries: this.failedDeliveries,
      lostEvents: this.lostEvents,
      unconfirmedEvents: this.unconfirmedEvents,
      lostContentItems: this.lostContentItems,
      unconfirmedContentItems: this.unconfirmedContentItems,
      ...(this.incident ? { firstFailureAt: this.incident.first } : {}),
      ...(this.lastFailureAt ? { lastFailureAt: this.lastFailureAt } : {}),
      ...(this.lastFailureReasonCode ? { lastFailureReasonCode: this.lastFailureReasonCode } : {}),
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

  recordContentLoss(code: string, count = 1): void {
    if (Number.isSafeInteger(count) && count > 0) {
      this.failure(code, "contentLost", count);
    }
  }

  /** This outcome already has a durable gap row; update independent health without emitting another gap. */
  recordPersistedContentOutcome(
    code: string,
    count: number,
    disposition: "lost" | "unconfirmed",
  ): void {
    if (!Number.isSafeInteger(count) || count < 1) {
      return;
    }
    if (disposition === "lost") {
      this.lostContentItems += count;
    } else {
      this.unconfirmedContentItems += count;
    }
    this.reasonCode = /^AUDIT_[A-Z0-9_]{1,58}$/.test(code) ? code : "AUDIT_WRITER_UNAVAILABLE";
    this.lastFailureAt = new Date().toISOString();
    this.lastFailureReasonCode = this.reasonCode;
    this.reportHealth(this.reasonCode);
  }

  private reportHealth(reason: string): void {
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

  private failure(
    code: string,
    disposition: "failed" | "lost" | "unconfirmed" | "contentLost" | "contentUnconfirmed",
    count = 1,
    eventId?: string,
  ): void {
    const now = new Date().toISOString();
    const reason = /^AUDIT_[A-Z0-9_]{1,58}$/.test(code) ? code : "AUDIT_WRITER_UNAVAILABLE";
    this.lastFailureAt = now;
    this.lastFailureReasonCode = reason;
    this.incident ??= {
      first: now,
      last: now,
      reasons: new Set(),
      lost: 0,
      unconfirmed: 0,
      contentLost: 0,
    };
    this.incident.last = now;
    this.incident.reasons.add(reason);
    if (disposition === "lost" || disposition === "unconfirmed") {
      if (
        this.incident.lost + this.incident.unconfirmed === 0 &&
        count === 1 &&
        eventId &&
        opaqueAuditEventId.test(eventId)
      ) {
        this.incident.affectedEventId = eventId;
      } else {
        delete this.incident.affectedEventId;
      }
    }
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
    if (disposition === "contentLost") {
      this.lostContentItems += count;
      this.incident.contentLost += count;
    }
    if (disposition === "contentUnconfirmed") {
      this.unconfirmedContentItems += count;
      this.incident.contentLost += count;
    }
    this.reportHealth(reason);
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
      const result = await this.options.write(
        item.event,
        controller.signal,
        item.content,
        item.replayRefs,
      );
      if (this.closed || this.pending[0] !== item) {
        return;
      }
      this.remove(item);
      if (!item.gap) {
        this.disposition(item.event, result === "suppressed" ? "suppressed" : "delivered");
      }
      this.queueGap(item.event.installationId);
      if (
        this.incident &&
        !this.incident.lost &&
        !this.incident.unconfirmed &&
        !this.incident.contentLost &&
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
        // A missing acknowledgement can mean this exact gap already committed.
        // Retry the immutable record on its own clock without delaying healthy rows.
        this.retryGap = item;
        const backoff = Math.min(30_000, this.retryDelayMs * 2 ** Math.min(item.attempts - 1, 20));
        this.gapRetryAt = Date.now() + backoff;
        this.scheduleGapRetry();
      } else if (item.attempts >= this.maxAttempts) {
        this.remove(item);
        const outcome = item.uncertain ? "unconfirmed" : "lost";
        const contentCount = item.content?.length || item.fallbackContentCount || 0;
        if (contentCount > 0) {
          this.failure(
            item.fallbackContentCode ?? code,
            outcome === "unconfirmed" ? "contentUnconfirmed" : "contentLost",
            contentCount,
          );
        }
        this.failure(code, outcome, 1, item.event.id);
        this.disposition(item.event, outcome);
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
    const singleton =
      current && prior.lost + prior.unconfirmed + current.lost + current.unconfirmed === 1
        ? (prior.affectedEventId ?? current.affectedEventId)
        : undefined;
    this.incident = current
      ? {
          first: prior.first < current.first ? prior.first : current.first,
          last: prior.last > current.last ? prior.last : current.last,
          reasons: new Set([...prior.reasons, ...current.reasons]),
          lost: prior.lost + current.lost,
          unconfirmed: prior.unconfirmed + current.unconfirmed,
          contentLost: prior.contentLost + current.contentLost,
          ...(singleton ? { affectedEventId: singleton } : {}),
        }
      : prior;
  }

  private queueGap(installationId: string): void {
    if (this.queuedGap || this.closed) {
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
      this.queuedGap = retry;
      this.pending.push(retry);
      this.bytes += retry.bytes;
      return;
    }
    const incident = this.incident;
    if (!incident || !(incident.lost || incident.unconfirmed || incident.contentLost)) {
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
        ...(incident.contentLost ? { lostContentItemCount: incident.contentLost } : {}),
        ...(incident.affectedEventId ? { affectedEventId: incident.affectedEventId } : {}),
        countAccuracy: incident.unconfirmed ? "unknown" : "exact",
        coverage: "partial",
      },
    };
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.pending.length >= this.maxEvents || bytes > this.maxBytes - this.bytes) {
      return;
    }
    this.incident = undefined;
    this.queuedGap = {
      event,
      bytes,
      enqueuedAt: Date.now(),
      enqueuedMonotonic: performance.now(),
      attempts: 0,
      uncertain: false,
      gap: incident,
    };
    this.pending.unshift(this.queuedGap);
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
        this.queuedGap = undefined;
        this.mergeIncident(item.gap);
      } else {
        const outcome = item === head || item.uncertain ? "unconfirmed" : "lost";
        const contentCount = item.content?.length || item.fallbackContentCount || 0;
        if (contentCount > 0) {
          this.failure(
            item.fallbackContentCode ?? "AUDIT_SHUTDOWN_TIMEOUT",
            outcome === "unconfirmed" ? "contentUnconfirmed" : "contentLost",
            contentCount,
          );
        }
        this.failure("AUDIT_SHUTDOWN_TIMEOUT", outcome, 1, item.event.id);
        this.disposition(item.event, outcome);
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
    if (item === this.queuedGap) {
      this.queuedGap = undefined;
    }
  }
}
