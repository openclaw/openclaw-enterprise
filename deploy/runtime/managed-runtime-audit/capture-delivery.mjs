import { request } from "node:https";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";

import { prepareRuntimeAuditContent } from "./protected-content.ts";

const MAX_QUEUE_BYTES = 16 * 1024 * 1024;
const MAX_QUEUE_ITEMS = 64;
const MAX_ENVELOPE_BYTES = 8 * 1024 * 1024;
const POLICY_REFRESH_MS = 5000;
const POLICY_MAX_AGE_MS = 15000;

function send(url, headers, agent, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers, agent, signal }, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        if (data.length < 2048) data += chunk.toString("utf8").slice(0, 2048 - data.length);
      });
      res.on("end", () => resolve({ status: res.statusCode, data }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** Only authenticated ciphertext enters the bounded, process-local retry and holding queues. */
export function createRuntimeCaptureDelivery(endpoint, headers, agent) {
  const policyUrl = new URL(endpoint.href + "/capture-policy");
  const contentUrl = new URL(endpoint.href + "/content");
  const gapUrl = new URL(endpoint.href + "/content-gap");
  const stop = new AbortController();
  const pending = [];
  const held = new Map();
  const key = randomBytes(32);
  let bytes = 0;
  let heldBytes = 0;
  let policy;
  let policyAt = 0;
  let refreshing = false;
  let sending = false;
  let retry;
  let warned = false;
  let gapCount = 0;
  function seal(text) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  }
  function open(value) {
    const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
  }

  function gap(report = false, count = 1) {
    if (report) gapCount = Math.min(1_000_000, gapCount + count);
    if (!warned) {
      warned = true;
      process.emitWarning("Protected runtime audit content is unavailable or was dropped.");
    }
  }
  async function refresh() {
    if (refreshing || stop.signal.aborted) return;
    refreshing = true;
    try {
      for (const [id, item] of held)
        if (!item.owned && Date.now() - item.at > 30_000) {
          held.delete(id);
          heldBytes -= item.value.length;
          gap(true);
        }
      const response = await send(
        policyUrl,
        headers,
        agent,
        "{}",
        AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
      );
      if (response.status !== 200) throw new Error("policy unavailable");
      const value = JSON.parse(response.data);
      if (
        typeof value.version !== "string" ||
        typeof value.enabled !== "boolean" ||
        (value.enabled &&
          (!Number.isSafeInteger(value.maxItemBytes) ||
            value.maxItemBytes < 1 ||
            value.maxItemBytes > 8_388_608))
      )
        throw new Error("invalid policy");
      policy = value;
      policyAt = Date.now();
      if (gapCount) {
        const count = gapCount;
        const reported = await send(
          gapUrl,
          headers,
          agent,
          JSON.stringify({ count }),
          AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
        );
        if (reported.status === 204) gapCount -= count;
      }
    } catch {
      // An expired snapshot cannot authorize content transmission.
    } finally {
      refreshing = false;
    }
  }
  function prepare(items, budget = MAX_ENVELOPE_BYTES - 8192) {
    const current = Date.now() - policyAt <= POLICY_MAX_AGE_MS ? policy : undefined;
    let remaining = Math.min(MAX_ENVELOPE_BYTES - 8192, budget);
    const selected = [];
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
            ...(safe.partial || item.partial ? { partial: true } : {}),
            ...(safe.redacted ? { redacted: true } : {}),
          });
        }
      }
    }
    return { policyVersion: current?.version ?? "unknown", items: selected };
  }
  async function drain() {
    if (sending || stop.signal.aborted) return;
    sending = true;
    try {
      while (pending.length && !stop.signal.aborted) {
        const item = pending[0];
        let status = 0;
        try {
          status =
            (
              await send(
                contentUrl,
                headers,
                agent,
                open(item.sealed),
                AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]),
              )
            ).status ?? 0;
        } catch {
          /* Retry this observation only. */
        }
        if (stop.signal.aborted) break;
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
          gap(true);
        } else {
          retry = setTimeout(
            () => {
              retry = undefined;
              void drain();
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
  function submit(event, prepared) {
    if (stop.signal.aborted || !prepared.items.length) return;
    const body = JSON.stringify({ event, ...prepared });
    const size = Buffer.byteLength(body);
    if (
      size > MAX_ENVELOPE_BYTES ||
      pending.length + held.size >= MAX_QUEUE_ITEMS ||
      size + 28 > MAX_QUEUE_BYTES - bytes - heldBytes
    ) {
      gap(true);
      return;
    }
    const sealed = seal(body);
    pending.push({ sealed, bytes: sealed.length, attempts: 0 });
    bytes += sealed.length;
    if (!retry) void drain();
  }
  const timer = setInterval(() => void refresh(), POLICY_REFRESH_MS);
  timer.unref();
  void refresh();
  return {
    reportDrop(count = 1) {
      gap(true, count);
    },
    status() {
      return Date.now() - policyAt <= POLICY_MAX_AGE_MS ? policy : undefined;
    },
    prepare,
    prepareHeld(items, owned = false) {
      const free = MAX_QUEUE_BYTES - bytes - heldBytes;
      if (stop.signal.aborted || pending.length + held.size >= MAX_QUEUE_ITEMS || free < 8192) {
        gap(true, Math.max(1, Math.min(items.length, 16)));
        return undefined;
      }
      const prepared = prepare(items, free - 8192);
      const text = JSON.stringify(prepared);
      if (
        pending.length + held.size >= MAX_QUEUE_ITEMS ||
        Buffer.byteLength(text) + 28 > MAX_QUEUE_BYTES - bytes - heldBytes
      ) {
        gap(true, Math.max(1, Math.min(items.length, 16)));
        return undefined;
      }
      const value = seal(text);
      const id = randomUUID();
      held.set(id, { value, at: Date.now(), owned });
      heldBytes += value.length;
      return { id };
    },
    submitHeld(event, handle) {
      const item = held.get(handle?.id);
      if (!item) return;
      held.delete(handle.id);
      heldBytes -= item.value.length;
      submit(event, JSON.parse(open(item.value)));
    },
    discardHeld(handle) {
      const item = held.get(handle?.id);
      if (!item) return;
      held.delete(handle.id);
      heldBytes -= item.value.length;
      gap(true);
    },
    abandonHeld(handle) {
      const item = held.get(handle?.id);
      if (!item) return;
      held.delete(handle.id);
      heldBytes -= item.value.length;
    },
    submit,
    observe(event, items) {
      submit(event, prepare(items));
    },
    close() {
      clearInterval(timer);
      clearTimeout(retry);
      stop.abort();
      if (pending.length) gap(true, pending.length);
      if (held.size) gap(true, held.size);
      pending.length = 0;
      held.clear();
      bytes = 0;
      heldBytes = 0;
      key.fill(0);
    },
  };
}
