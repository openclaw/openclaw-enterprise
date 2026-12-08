import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import type { OutgoingHttpHeaders } from "node:http";
import { request, type Agent } from "node:https";

import { prepareRuntimeAuditContent } from "./protected-content.ts";

export type RuntimeCaptureContentKind = Parameters<typeof prepareRuntimeAuditContent>[0];

export type RuntimeCaptureInputItem = {
  kind: RuntimeCaptureContentKind;
  value?: unknown;
  available?: boolean;
  partial?: boolean;
};

export type RuntimeCaptureHandle = { id: string };

export type RuntimeCapturePolicySnapshot =
  { version: string; enabled: false } | { version: string; enabled: true; maxItemBytes: number };

type PreparedCaptureItem = {
  kind: RuntimeCaptureContentKind;
  value?: unknown;
  available?: false;
  partial?: true;
  redacted?: true;
};

type PreparedCaptureEnvelope = {
  policyVersion: string;
  items: PreparedCaptureItem[];
};

type PendingCaptureItem = {
  sealed: Buffer;
  bytes: number;
  attempts: number;
  count: number;
  eventId: string | undefined;
  uncertain: boolean;
  inFlight: boolean;
};

type HeldCaptureItem = {
  value: Buffer;
  at: number;
  owned: boolean;
  count: number;
  eventId: string | undefined;
};

type GapDisposition = "lost" | "unconfirmed";

type GapBucket = {
  count: number;
  eventId: string | undefined;
};

type GapBatch = {
  batchId: string;
  occurredAt: string;
  count: number;
  disposition: GapDisposition;
  eventId?: string;
};

type RuntimeAuditEventEnvelope = Record<string, unknown> & {
  eventId?: string;
};

const MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_QUEUE_ITEMS = 64;
const MAX_ENVELOPE_BYTES = 8 * 1024 * 1024;
const POLICY_REFRESH_MS = 5000;
const POLICY_MAX_AGE_MS = 15000;

async function within(promise: Promise<void> | undefined, ms: number): Promise<void> {
  if (!promise || ms <= 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function send(
  url: URL,
  headers: OutgoingHttpHeaders,
  agent: Agent,
  body: string,
  signal: AbortSignal,
): Promise<{ status: number | undefined; data: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers, agent, signal }, (res) => {
      let data = "";
      res.on("data", (chunk: Buffer | string) => {
        if (data.length < 2048) {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          data += text.slice(0, 2048 - data.length);
        }
      });
      res.on("end", () => resolve({ status: res.statusCode, data }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function parsePolicySnapshot(raw: string): RuntimeCapturePolicySnapshot {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object") {
    throw new Error("invalid policy");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.version !== "string" || typeof record.enabled !== "boolean") {
    throw new Error("invalid policy");
  }
  if (!record.enabled) {
    return { version: record.version, enabled: false };
  }
  if (
    typeof record.maxItemBytes !== "number" ||
    !Number.isSafeInteger(record.maxItemBytes) ||
    record.maxItemBytes < 1 ||
    record.maxItemBytes > 8_388_608
  ) {
    throw new Error("invalid policy");
  }
  return {
    version: record.version,
    enabled: true,
    maxItemBytes: record.maxItemBytes,
  };
}

/** Only authenticated ciphertext enters the bounded, process-local retry and holding queues. */
export function createRuntimeCaptureDelivery(
  endpoint: URL,
  headers: OutgoingHttpHeaders,
  agent: Agent,
) {
  const policyUrl = new URL(endpoint.href + "/capture-policy");
  const contentUrl = new URL(endpoint.href + "/content");
  const gapUrl = new URL(endpoint.href + "/content-gap");
  const stop = new AbortController();
  const deliveryStop = new AbortController();
  const pending: PendingCaptureItem[] = [];
  const held = new Map<string, HeldCaptureItem>();
  const key = randomBytes(32);
  let bytes = 0;
  let heldBytes = 0;
  let policy: RuntimeCapturePolicySnapshot | undefined;
  let policyAt = 0;
  let refreshing = false;
  let sending = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let warned = false;
  const gaps: Record<GapDisposition, GapBucket> = {
    lost: { count: 0, eventId: undefined },
    unconfirmed: { count: 0, eventId: undefined },
  };
  const gapPending = () => gaps.lost.count + gaps.unconfirmed.count > 0;
  let gapBatch: GapBatch | undefined;
  let reporting: Promise<void> | undefined;
  let activeDrain: Promise<void> | undefined;
  let closing = false;
  let closePromise: Promise<void> | undefined;

  function seal(text: string): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }

  function open(value: Buffer): string {
    const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
  }

  function gap(
    report = false,
    count = 1,
    eventId?: string,
    disposition: GapDisposition = "lost",
  ): void {
    if (report && Number.isSafeInteger(count) && count > 0) {
      const bucket = gaps[disposition];
      bucket.eventId =
        bucket.count === 0 &&
        count === 1 &&
        typeof eventId === "string" &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(eventId)
          ? eventId
          : undefined;
      bucket.count = Math.min(Number.MAX_SAFE_INTEGER, bucket.count + count);
    }
    if (!warned) {
      warned = true;
      process.emitWarning("Protected runtime audit content is unavailable or was dropped.");
    }
  }

  function reportGap(signal: AbortSignal = stop.signal): Promise<void> {
    if (reporting) {
      return reporting;
    }
    if (!gapBatch && gapPending()) {
      const disposition: GapDisposition = gaps.lost.count ? "lost" : "unconfirmed";
      const bucket = gaps[disposition];
      const count = Math.min(1_000_000, bucket.count);
      bucket.count -= count;
      gapBatch = {
        batchId: randomUUID(),
        occurredAt: new Date().toISOString(),
        count,
        disposition,
        ...(count === 1 && bucket.eventId ? { eventId: bucket.eventId } : {}),
      };
      bucket.eventId = undefined;
    }
    if (!gapBatch) {
      return Promise.resolve();
    }
    const batch = gapBatch;
    reporting = (async () => {
      try {
        const response = await send(gapUrl, headers, agent, JSON.stringify(batch), signal);
        if (response.status === 204 && gapBatch === batch) {
          gapBatch = undefined;
        }
      } catch {
        /* Keep the exact batch identity and count for retry. */
      }
    })().finally(() => {
      reporting = undefined;
    });
    return reporting;
  }

  async function refresh(): Promise<void> {
    if (refreshing || stop.signal.aborted) {
      return;
    }
    refreshing = true;
    try {
      for (const [id, item] of held) {
        if (!item.owned && Date.now() - item.at > 30_000) {
          held.delete(id);
          heldBytes -= item.value.length;
          gap(true, item.count, item.eventId);
        }
      }
      const response = await send(
        policyUrl,
        headers,
        agent,
        "{}",
        AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
      );
      if (response.status !== 200) {
        throw new Error("policy unavailable");
      }
      policy = parsePolicySnapshot(response.data);
      policyAt = Date.now();
    } catch {
      // An expired snapshot cannot authorize content transmission.
    } finally {
      refreshing = false;
      if (!closing) {
        await reportGap(AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]));
      }
    }
  }

  function prepare(
    items: readonly RuntimeCaptureInputItem[],
    budget = MAX_ENVELOPE_BYTES - 8192,
  ): PreparedCaptureEnvelope {
    const current = Date.now() - policyAt <= POLICY_MAX_AGE_MS ? policy : undefined;
    let remaining = Math.min(MAX_ENVELOPE_BYTES - 8192, budget);
    const selected: PreparedCaptureItem[] = [];
    for (const item of items.slice(0, 16)) {
      if (!current) {
        selected.push({ kind: item.kind, available: false });
        gap();
      } else if (!current.enabled) {
        selected.push({ kind: item.kind });
      } else if (item.available === false || remaining < 1) {
        selected.push({ kind: item.kind, available: false });
        gap();
      } else {
        const safe = prepareRuntimeAuditContent(
          item.kind,
          item.value,
          Math.min(current.maxItemBytes, remaining),
        );
        if (!safe) {
          selected.push({ kind: item.kind, available: false });
          gap();
        } else {
          remaining -= safe.bytes + 256;
          selected.push({
            kind: item.kind,
            value: safe.value,
            ...(safe.partial || item.partial ? { partial: true as const } : {}),
            ...(safe.redacted ? { redacted: true as const } : {}),
          });
        }
      }
    }
    return { policyVersion: current?.version ?? "unknown", items: selected };
  }

  async function drain(): Promise<void> {
    if (sending || stop.signal.aborted || deliveryStop.signal.aborted) {
      return;
    }
    sending = true;
    try {
      while (pending.length && !stop.signal.aborted && !deliveryStop.signal.aborted) {
        const item = pending[0];
        if (!item) {
          break;
        }
        let status = 0;
        try {
          item.inFlight = true;
          status =
            (
              await send(
                contentUrl,
                headers,
                agent,
                open(item.sealed),
                AbortSignal.any([stop.signal, deliveryStop.signal, AbortSignal.timeout(2000)]),
              )
            ).status ?? 0;
          if (status >= 500 || status === 408) {
            item.uncertain = true;
          }
        } catch {
          item.uncertain = true;
        } finally {
          item.inFlight = false;
        }
        if (stop.signal.aborted || deliveryStop.signal.aborted) {
          break;
        }
        if (status === 202) {
          pending.shift();
          bytes -= item.bytes;
          warned = false;
        } else if (
          ++item.attempts >= 3 ||
          (status >= 400 && status < 500 && status !== 408 && status !== 429)
        ) {
          pending.shift();
          bytes -= item.bytes;
          gap(true, item.count, item.eventId, item.uncertain ? "unconfirmed" : "lost");
        } else {
          if (closing) {
            continue;
          }
          retry = setTimeout(
            () => {
              retry = undefined;
              void kickDrain();
            },
            250 * 2 ** (item.attempts - 1),
          );
          retry.unref();
          break;
        }
      }
    } finally {
      sending = false;
    }
  }

  function kickDrain(): Promise<void> {
    if (activeDrain) {
      return activeDrain;
    }
    activeDrain = drain().finally(() => {
      activeDrain = undefined;
      if (pending.length && !retry && !deliveryStop.signal.aborted && !stop.signal.aborted) {
        queueMicrotask(() => void kickDrain());
      }
    });
    return activeDrain;
  }

  function submit(
    event: RuntimeAuditEventEnvelope | undefined,
    prepared: PreparedCaptureEnvelope,
  ): void {
    if (!prepared.items.length) {
      return;
    }
    if (closing || stop.signal.aborted) {
      gap(true, prepared.items.length, event?.eventId);
      return;
    }
    const body = JSON.stringify({ event, ...prepared });
    const size = Buffer.byteLength(body);
    if (
      size > MAX_ENVELOPE_BYTES ||
      pending.length + held.size >= MAX_QUEUE_ITEMS ||
      size + 28 > MAX_QUEUE_BYTES - bytes - heldBytes
    ) {
      gap(true, prepared.items.length, event?.eventId);
      return;
    }
    const sealed = seal(body);
    pending.push({
      sealed,
      bytes: sealed.length,
      attempts: 0,
      count: prepared.items.length,
      eventId: event?.eventId,
      uncertain: false,
      inFlight: false,
    });
    bytes += sealed.length;
    if (!retry) {
      void kickDrain();
    }
  }

  const timer = setInterval(() => void refresh(), POLICY_REFRESH_MS);
  timer.unref();
  void refresh();

  return {
    reportDrop(count = 1): void {
      gap(true, count);
    },
    status(): RuntimeCapturePolicySnapshot | undefined {
      return Date.now() - policyAt <= POLICY_MAX_AGE_MS ? policy : undefined;
    },
    prepareHeld(
      items: readonly RuntimeCaptureInputItem[],
      owned = false,
      eventId?: string,
    ): RuntimeCaptureHandle | undefined {
      const free = MAX_QUEUE_BYTES - bytes - heldBytes;
      if (
        closing ||
        stop.signal.aborted ||
        pending.length + held.size >= MAX_QUEUE_ITEMS ||
        free < 8192
      ) {
        gap(true, Math.max(1, Math.min(items.length, 16)), eventId);
        return undefined;
      }
      const prepared = prepare(items, free - 8192);
      const text = JSON.stringify(prepared);
      if (
        pending.length + held.size >= MAX_QUEUE_ITEMS ||
        Buffer.byteLength(text) + 28 > MAX_QUEUE_BYTES - bytes - heldBytes
      ) {
        gap(true, Math.max(1, Math.min(items.length, 16)), eventId);
        return undefined;
      }
      const value = seal(text);
      const id = randomUUID();
      held.set(id, { value, at: Date.now(), owned, count: prepared.items.length, eventId });
      heldBytes += value.length;
      return { id };
    },
    submitHeld(
      event: RuntimeAuditEventEnvelope | undefined,
      handle: RuntimeCaptureHandle | undefined,
    ): void {
      if (!handle) {
        return;
      }
      const item = held.get(handle.id);
      if (!item) {
        return;
      }
      held.delete(handle.id);
      heldBytes -= item.value.length;
      submit(event, JSON.parse(open(item.value)) as PreparedCaptureEnvelope);
    },
    discardHeld(handle: RuntimeCaptureHandle | undefined): void {
      if (!handle) {
        return;
      }
      const item = held.get(handle.id);
      if (!item) {
        return;
      }
      held.delete(handle.id);
      heldBytes -= item.value.length;
      gap(true, item.count, item.eventId);
    },
    abandonHeld(handle: RuntimeCaptureHandle | undefined): void {
      if (!handle) {
        return;
      }
      const item = held.get(handle.id);
      if (!item) {
        return;
      }
      held.delete(handle.id);
      heldBytes -= item.value.length;
    },
    close(deadlineMs = 1500): Promise<void> {
      if (closePromise) {
        return closePromise;
      }
      closing = true;
      clearInterval(timer);
      clearTimeout(retry);
      retry = undefined;
      closePromise = (async () => {
        const deadline = performance.now() + Math.max(0, deadlineMs);
        const reserve = Math.min(500, Math.max(0, deadlineMs / 3));
        if (pending.length) {
          void kickDrain();
        }
        await within(activeDrain, Math.max(0, deadline - performance.now() - reserve));
        deliveryStop.abort();
        await within(activeDrain, Math.min(50, Math.max(0, deadline - performance.now())));
        for (const item of pending) {
          gap(
            true,
            item.count,
            item.eventId,
            item.uncertain || item.inFlight ? "unconfirmed" : "lost",
          );
        }
        for (const item of held.values()) {
          gap(true, item.count, item.eventId);
        }
        pending.length = 0;
        held.clear();
        bytes = 0;
        heldBytes = 0;
        for (
          let tries = 0;
          tries < 3 && (gapBatch || gapPending()) && performance.now() < deadline;
          tries++
        ) {
          const remaining = Math.max(1, Math.floor(deadline - performance.now()));
          await within(
            reportGap(AbortSignal.any([stop.signal, AbortSignal.timeout(remaining)])),
            remaining,
          );
        }
        if (gapBatch || gapPending()) {
          process.emitWarning(
            "Protected runtime audit gap reporting did not complete before shutdown.",
          );
        }
        stop.abort();
        key.fill(0);
      })();
      return closePromise;
    },
  };
}
