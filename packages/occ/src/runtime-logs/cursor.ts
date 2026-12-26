import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { RuntimeLogSourceId } from "@openclaw-enterprise/contracts";

const PURPOSE = "occ-runtime-logs-cursor";
const LINE_HASH_PURPOSE = "occ-runtime-logs-line-hash";
/**
 * v2 cursors carry keyed line hashes and authenticate the version. v1 carried
 * plain SHA-256 line hashes that no longer match; a v1 cursor that still
 * verifies is treated as expired, so the next read starts a new audited view
 * with a `cursor_expired` gap instead of de-duplicating against stale hashes.
 */
const VERSION = "v2";
const LEGACY_VERSION = "v1";
export const RUNTIME_LOG_CURSOR_TTL_MS = 60 * 60 * 1000;
export const RUNTIME_LOG_MAX_FRONTIER_HASHES = 16;
export const MAX_RECOVERY_HASHES = 8;
export const MAX_BLOCKED_REREADS = 5;
export const RESUME_OVERLAP_SECONDS = 2;
const MAX_HASHES = 48;
// The request schema accepts 1,900 base64url payload characters.
const MAX_PAYLOAD_BYTES = 1425;

/** Identity a cursor is bound to; a cursor never crosses principals, Agents or revisions. */
export interface RuntimeLogCursorBinding {
  readonly principalId: string;
  readonly agentId: string;
  readonly revisionId: string;
  readonly source: RuntimeLogSourceId;
}

export interface SandboxLogWindowCheckpoint {
  readonly since: string | null;
  readonly tailLines: number;
  readonly count: number;
  readonly seen: number;
  readonly hash: string;
  readonly total: number;
}

export interface ContainerLogWindowCheckpoint {
  readonly sinceTime: string | null;
  /** A byte cut narrowed the read, not the requested delivery interval. */
  readonly recovery?: {
    readonly floor: string;
    readonly hashes: readonly string[];
    readonly clipped: boolean;
    /** Unreturned rows that may round out, including a timed partial behind a page cut. */
    readonly pending?: { readonly oldest: number; readonly count: number };
  };
  /** A response is still draining, independently of the Driver's byte limit. */
  readonly responsePending?: boolean;
  /** Known unread rows. Zero marks the Driver cut that completed the response. */
  readonly responseRemaining?: number;
  /** Original ordered unread span, including any prefix delivered across a later byte cut. */
  readonly responseWitness?: {
    readonly count: number;
    readonly depthMs: number;
    readonly hash: string;
  };
  /** How far the final attempt can reach without fetching the same cut again. */
  readonly finalOverlapMs?: number;
  /** Consecutive byte cuts before the signed recovery prefix. */
  readonly blocked?: number;
  /** Recheck a hidden trailing boundary before consuming the next retry. */
  readonly recheckOverlap?: boolean;
  /** A moving read supplied sinceTime, but the view has no delivery cutoff. */
  readonly unbounded?: boolean;
  readonly tailLines: number;
  readonly count: number;
  readonly seen: number;
  readonly hash: string;
  readonly truncated: boolean;
  readonly baseTime: string | null;
  readonly baseHashes: readonly string[];
  readonly baseComplete: boolean;
  readonly basePositional?: boolean;
  readonly baseCount?: number;
  /** Only the original window can overlap the pre-cut time frontier. */
  readonly overlapEnd?: number;
  /** Packed keyed digests of the remaining window after one to eight rows roll off. */
  readonly suffix?: string;
  /** Oldest time of the original signed overlap, excluding later appends. */
  readonly oldestTime?: string;
  /** Bit i distinguishes shift i + 1 from the unshifted prefix. */
  readonly distinctRolls?: number;
  /** The same bit rules out the starts at shifts 1 through i. */
  readonly distinctShiftedRolls?: number;
}

export interface RuntimeLogCursorPosition {
  readonly viewId: string;
  readonly container?: string;
  readonly pod: string;
  readonly podUid: string;
  readonly restartCount: number;
  readonly previous: boolean;
  /**
   * Kubelet time of the newest line delivered, or null before any line. The sandbox
   * source stores its resume time here instead, which trails the newest line.
   */
  readonly lastTime: string | null;
  /**
   * Hashes of the raw lines delivered at `lastTime` (sandbox: at or after it, one per
   * occurrence), for overlap de-duplication.
   */
  readonly lastHashes: readonly string[];
  /** The fetched tail did not omit earlier occurrences at the delivered frontier. */
  readonly frontierComplete?: boolean;
  /**
   * Container lines delivered at `lastTime`, including those whose hashes no longer
   * fit in `lastHashes`. Null means unknown even if the stored history is short;
   * legacy cursors omit the count.
   */
  readonly frontierCount?: number | null;
  /** Container PEM context; absent on legacy cursors and unknown initial tails. */
  readonly pemOpen?: boolean;
  /** Conservative delivered-time frontier; null cannot establish forward chronology. */
  readonly pemAfterTime?: string | null;
  /** Authenticated value-prefix progress while a Sandbox response is byte-cut. */
  readonly sandboxWindow?: SandboxLogWindowCheckpoint;
  /** Delivery bound when the Driver reads a narrower overlap. */
  readonly sinceTime?: string;
  /** After a Driver cut, apply the bound without rereading the entire interval. */
  readonly afterCut?: boolean;
  /** Authenticated raw-window progress after a page cut or a clock step. */
  readonly containerWindow?: ContainerLogWindowCheckpoint;
  readonly issuedAt: number;
}

export type RuntimeLogCursorDecode =
  | { readonly status: "valid"; readonly position: RuntimeLogCursorPosition }
  | { readonly status: "expired"; readonly position: RuntimeLogCursorPosition }
  | { readonly status: "invalid" };

export interface RuntimeLogCursorCodec {
  encode(binding: RuntimeLogCursorBinding, position: RuntimeLogCursorPosition): string;
  decode(token: string, binding: RuntimeLogCursorBinding, now?: number): RuntimeLogCursorDecode;
  /**
   * Keyed 96-bit digest of raw log text for cursor de-duplication and window
   * checkpoints. Cursors are signed, not encrypted, so a plain hash of an
   * unredacted line would let a reader test guesses for masked values offline.
   */
  lineHash(raw: string): string;
}

export function newRuntimeLogViewId(): string {
  return `rlv_${randomUUID()}`;
}

function bindingHash(binding: RuntimeLogCursorBinding): string {
  return createHash("sha256")
    .update([binding.principalId, binding.agentId, binding.revisionId, binding.source].join("\0"))
    .digest("base64url")
    .slice(0, 22);
}

function mac(secret: string, value: string): string {
  return createHmac("sha256", secret)
    .update(`${PURPOSE}\0${VERSION}\0${value}`)
    .digest("base64url");
}

function legacyMac(secret: string, value: string): string {
  return createHmac("sha256", secret).update(`${PURPOSE}\0${value}`).digest("base64url");
}

function sameMac(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Kubelet UTC timestamp, with its original nanosecond precision retained. */
export function validRuntimeLogFrontierTime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
  );
}

/** Kubelet RFC 3339 times trim trailing zeros; pad the fraction before comparing. */
export function runtimeLogTimeKey(value: string): string {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  return match === null ? value : `${match[1]}.${(match[2] ?? "").padEnd(9, "0")}Z`;
}

function validLineHash(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{16}$/.test(value);
}

function decodePackedHashes(value: unknown, limit: 16 | 48): string[] | undefined {
  const pattern = limit === 16 ? /^(?:[A-Za-z0-9_-]{16}){0,16}$/ : /^(?:[A-Za-z0-9_-]{16}){0,48}$/;
  return typeof value === "string" && pattern.test(value)
    ? (value.match(/.{16}/g) ?? [])
    : undefined;
}

function sandboxWindow(value: unknown): SandboxLogWindowCheckpoint | undefined {
  if (!Array.isArray(value) || value.length !== 6) {
    return undefined;
  }
  const [since, tailLines, count, seen, hash, total] = value as unknown[];
  if (
    (since !== null && !validRuntimeLogFrontierTime(since)) ||
    !Number.isSafeInteger(tailLines) ||
    (tailLines as number) < 1 ||
    (tailLines as number) > 1000 ||
    !Number.isSafeInteger(count) ||
    (count as number) < 0 ||
    !Number.isSafeInteger(seen) ||
    (seen as number) < (count as number) ||
    (seen as number) > (tailLines as number) ||
    !validLineHash(hash) ||
    !Number.isSafeInteger(total) ||
    (total as number) < (seen as number)
  ) {
    return undefined;
  }
  return {
    since: since as string | null,
    tailLines: tailLines as number,
    count: count as number,
    seen: seen as number,
    hash,
    total: total as number,
  };
}

function containerWindow(value: unknown): ContainerLogWindowCheckpoint | undefined {
  if (value === null || typeof value !== "object") {
    return undefined;
  }
  const window: Record<string, unknown> = Array.isArray(value)
    ? value.length === 10 || value.length === 11
      ? {
          sinceTime: value[0],
          tailLines: value[1],
          count: value[2],
          seen: value[3],
          hash: value[4],
          truncated: value[5],
          baseTime: value[6],
          baseHashes: decodePackedHashes(value[7], 16),
          baseComplete: value[8],
          ...(value.length === 10
            ? {}
            : { basePositional: value[10] === 0 || value[10] === 1 ? value[10] === 1 : value[10] }),
          ...(value[9] === null ? {} : { baseCount: value[9] }),
        }
      : {}
    : (value as Record<string, unknown>);
  if (
    (window.sinceTime !== null && !validRuntimeLogFrontierTime(window.sinceTime)) ||
    (window.baseTime !== null && !validRuntimeLogFrontierTime(window.baseTime)) ||
    !Number.isSafeInteger(window.tailLines) ||
    (window.tailLines as number) < 1 ||
    (window.tailLines as number) > 1000 ||
    !Number.isSafeInteger(window.count) ||
    (window.count as number) < 0 ||
    !Number.isSafeInteger(window.seen) ||
    (window.seen as number) < (window.count as number) ||
    (window.seen as number) > 1001 ||
    !validLineHash(window.hash) ||
    typeof window.truncated !== "boolean" ||
    typeof window.baseComplete !== "boolean" ||
    (window.basePositional !== undefined && typeof window.basePositional !== "boolean") ||
    !Array.isArray(window.baseHashes) ||
    window.baseHashes.length > 16 ||
    !window.baseHashes.every(validLineHash) ||
    (window.baseCount !== undefined &&
      (!Number.isSafeInteger(window.baseCount) ||
        (window.baseCount as number) < window.baseHashes.length ||
        (window.baseTime === null && window.baseCount !== 0)))
  ) {
    return undefined;
  }
  return {
    sinceTime: window.sinceTime as string | null,
    tailLines: window.tailLines as number,
    count: window.count as number,
    seen: window.seen as number,
    hash: window.hash,
    truncated: window.truncated,
    baseTime: window.baseTime as string | null,
    baseHashes: window.baseHashes as string[],
    baseComplete: window.baseComplete,
    ...(window.basePositional === undefined ? {} : { basePositional: window.basePositional }),
    ...(window.baseCount === undefined ? {} : { baseCount: window.baseCount as number }),
  };
}

// Older v2 readers infer a complete history from a short suffix without a
// count. If we evicted hashes, at least one more occurrence was delivered.
function partialHistoryMinimum(retained: number) {
  return retained < RUNTIME_LOG_MAX_FRONTIER_HASHES ? retained + 1 : undefined;
}

function containerRecovery(
  value: unknown,
  since: string | null | undefined,
  pending: unknown,
): ContainerLogWindowCheckpoint["recovery"] {
  if (!since || !Array.isArray(value) || value.length !== 3) {
    return undefined;
  }
  const [floor, packed, clipped] = value as unknown[];
  const hashes = decodePackedHashes(packed, 16);
  if (
    !validRuntimeLogFrontierTime(floor) ||
    runtimeLogTimeKey(floor) >= runtimeLogTimeKey(since) ||
    hashes === undefined ||
    hashes.length > MAX_RECOVERY_HASHES ||
    typeof clipped !== "boolean" ||
    (clipped && hashes.length !== MAX_RECOVERY_HASHES)
  ) {
    return undefined;
  }
  if (pending === undefined) {
    return { floor, hashes, clipped };
  }
  if (!Array.isArray(pending) || pending.length !== 2) {
    return undefined;
  }
  const [oldest, count] = pending as unknown[];
  if (
    typeof oldest !== "number" ||
    !Number.isSafeInteger(oldest) ||
    oldest < Date.parse(floor) ||
    oldest >= Date.parse(since) ||
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 1001
  ) {
    return undefined;
  }
  return { floor, hashes, clipped, pending: { oldest, count } };
}

function responseWitness(
  value: unknown,
  since: string | null | undefined,
  recovery: ContainerLogWindowCheckpoint["recovery"],
): ContainerLogWindowCheckpoint["responseWitness"] {
  if (!since || !recovery || !Array.isArray(value) || value.length !== 3) {
    return undefined;
  }
  const [count, depthMs, hash] = value as unknown[];
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 1001 ||
    typeof depthMs !== "number" ||
    !Number.isSafeInteger(depthMs) ||
    depthMs < 0 ||
    depthMs > Date.parse(since) - Date.parse(recovery.floor) ||
    !validLineHash(hash)
  ) {
    return undefined;
  }
  return { count, depthMs, hash };
}

function validOverlapMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= RESUME_OVERLAP_SECONDS * 1000
  );
}

function validRollMask(value: unknown, suffix: unknown): value is number {
  return (
    typeof suffix === "string" &&
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < 2 ** (suffix.length / 16)
  );
}

function position(value: unknown): RuntimeLogCursorPosition | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const hashes = typeof record.h === "string" ? decodePackedHashes(record.h, 48) : record.h;
  if (typeof record.h === "string" && hashes === undefined) {
    return undefined;
  }
  const window = record.w === undefined ? undefined : sandboxWindow(record.w);
  const container = record.cw === undefined ? undefined : containerWindow(record.cw);
  const overlapEnd = record.oe;
  const suffix = record.cs;
  const oldestTime = record.mt;
  const distinctRolls = record.rd;
  const distinctShiftedRolls = record.rs;
  const sinceTime = record.sf;
  const recovery = containerRecovery(record.rc, container?.sinceTime, record.rp);
  const responseRemaining = record.rn;
  const witness = responseWitness(record.rw, container?.sinceTime, recovery);
  const finalOverlapMs = record.rf;
  const blocked = record.rb;
  const frontierComplete = record.fu === undefined ? record.fc : record.fu;
  const frontierCount = record.fu === undefined ? record.fn : null;
  const hasPem = Object.hasOwn(record, "po") || Object.hasOwn(record, "pt");
  if (
    (record.w !== undefined && window === undefined) ||
    (record.cw !== undefined && container === undefined) ||
    (sinceTime !== undefined && !validRuntimeLogFrontierTime(sinceTime)) ||
    ((record.rc !== undefined || record.rp !== undefined) &&
      (recovery === undefined || sinceTime !== undefined || record.ub !== undefined)) ||
    (record.rr !== undefined && (record.rr !== 1 || recovery === undefined)) ||
    (responseRemaining !== undefined &&
      (recovery === undefined ||
        typeof responseRemaining !== "number" ||
        !Number.isSafeInteger(responseRemaining) ||
        responseRemaining < 0 ||
        responseRemaining > 1001 ||
        responseRemaining > 0 !== (record.rr === 1) ||
        (responseRemaining === 0 && (!container?.truncated || recovery.pending !== undefined)))) ||
    (record.rw !== undefined &&
      (witness === undefined || record.rr !== 1 || responseRemaining === undefined)) ||
    (finalOverlapMs !== undefined &&
      (record.rr !== 1 || blocked !== MAX_BLOCKED_REREADS || !validOverlapMs(finalOverlapMs))) ||
    (blocked !== undefined &&
      (recovery === undefined ||
        typeof blocked !== "number" ||
        !Number.isSafeInteger(blocked) ||
        blocked < 1 ||
        blocked > MAX_BLOCKED_REREADS)) ||
    (record.rq !== undefined && (record.rq !== 1 || !recovery?.clipped)) ||
    (record.ru !== undefined &&
      (record.ru !== 1 ||
        (record.rr !== 1 && recovery?.pending === undefined) ||
        record.rq !== undefined)) ||
    ((record.rq !== undefined || record.ru !== undefined) &&
      (typeof blocked !== "number" || blocked >= MAX_BLOCKED_REREADS)) ||
    (record.ub !== undefined &&
      (record.ub !== 1 || container?.sinceTime == null || sinceTime !== undefined)) ||
    (record.ac !== undefined &&
      (record.ac !== true || sinceTime === undefined || container !== undefined)) ||
    (oldestTime !== undefined &&
      (container?.sinceTime == null ||
        container.count !== container.seen ||
        container.truncated ||
        container.seen < 2 ||
        !validRuntimeLogFrontierTime(oldestTime))) ||
    (suffix !== undefined &&
      (container === undefined ||
        container.count !== container.seen ||
        typeof suffix !== "string" ||
        !/^(?:[A-Za-z0-9_-]{16}){1,8}$/.test(suffix) ||
        suffix.length !== Math.min(8, container.seen - 2) * 16)) ||
    (distinctRolls !== undefined &&
      (recovery === undefined || !validRollMask(distinctRolls, suffix))) ||
    (distinctShiftedRolls !== undefined &&
      (recovery === undefined || !validRollMask(distinctShiftedRolls, suffix))) ||
    (overlapEnd !== undefined &&
      (container === undefined ||
        typeof overlapEnd !== "number" ||
        !Number.isSafeInteger(overlapEnd) ||
        overlapEnd < 1 ||
        overlapEnd > container.seen)) ||
    (record.c !== undefined &&
      (typeof record.c !== "string" || !/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(record.c))) ||
    typeof record.v !== "string" ||
    typeof record.p !== "string" ||
    typeof record.u !== "string" ||
    !Number.isSafeInteger(record.r) ||
    (record.r as number) < 0 ||
    typeof record.pr !== "boolean" ||
    (record.t !== null && typeof record.t !== "string") ||
    !Array.isArray(hashes) ||
    hashes.length > MAX_HASHES ||
    !hashes.every(validLineHash) ||
    !Number.isSafeInteger(record.i) ||
    (frontierComplete !== undefined && typeof frontierComplete !== "boolean") ||
    (record.fu !== undefined &&
      (record.fc !== undefined || record.fn !== partialHistoryMinimum(hashes.length))) ||
    (frontierCount === null && (record.c === undefined || record.t === null)) ||
    (record.fn != null &&
      (!Number.isSafeInteger(record.fn) ||
        (record.fn as number) < hashes.length ||
        (record.t === null && record.fn !== 0))) ||
    (hasPem &&
      (typeof record.po !== "boolean" ||
        (record.pt !== null &&
          (!validRuntimeLogFrontierTime(record.pt) ||
            !validRuntimeLogFrontierTime(record.t) ||
            runtimeLogTimeKey(record.pt) !== runtimeLogTimeKey(record.t)))))
  ) {
    return undefined;
  }
  return {
    viewId: record.v,
    ...(record.c === undefined ? {} : { container: record.c as string }),
    pod: record.p,
    podUid: record.u,
    restartCount: record.r as number,
    previous: record.pr,
    lastTime: record.t as string | null,
    lastHashes: hashes as string[],
    issuedAt: record.i as number,
    ...(sinceTime === undefined ? {} : { sinceTime }),
    ...(record.ac === true ? { afterCut: true } : {}),
    ...(window === undefined ? {} : { sandboxWindow: window }),
    ...(container === undefined
      ? {}
      : {
          containerWindow: {
            ...container,
            ...(recovery === undefined ? {} : { recovery }),
            ...(record.rr === 1 ? { responsePending: true } : {}),
            ...(responseRemaining === undefined ? {} : { responseRemaining }),
            ...(witness === undefined ? {} : { responseWitness: witness }),
            ...(blocked === undefined ? {} : { blocked }),
            ...(finalOverlapMs === undefined ? {} : { finalOverlapMs }),
            ...(record.rq === 1 || record.ru === 1 ? { recheckOverlap: true } : {}),
            ...(record.ub === 1 ? { unbounded: true } : {}),
            ...(overlapEnd === undefined ? {} : { overlapEnd }),
            ...(suffix === undefined ? {} : { suffix }),
            ...(oldestTime === undefined ? {} : { oldestTime }),
            ...(distinctRolls === undefined ? {} : { distinctRolls }),
            ...(distinctShiftedRolls === undefined ? {} : { distinctShiftedRolls }),
          },
        }),
    ...(frontierComplete === undefined ? {} : { frontierComplete }),
    ...(frontierCount === undefined ? {} : { frontierCount: frontierCount as number | null }),
    ...(hasPem ? { pemOpen: record.po as boolean, pemAfterTime: record.pt as string | null } : {}),
  };
}

/**
 * HMAC-signed with the auth secret, the same construction as session binding.
 * Line hashes use a subkey derived from the same secret under a distinct purpose.
 */
export function createRuntimeLogCursorCodec(secret: string): RuntimeLogCursorCodec {
  if (typeof secret !== "string" || secret.length < 32) {
    throw new TypeError("The runtime log cursor secret must be at least 32 characters.");
  }
  const lineKey = createHmac("sha256", secret).update(LINE_HASH_PURPOSE).digest();
  return Object.freeze({
    lineHash(raw: string): string {
      return createHmac("sha256", lineKey).update(raw).digest("base64url").slice(0, 16);
    },
    encode(binding: RuntimeLogCursorBinding, value: RuntimeLogCursorPosition): string {
      const recovery = value.containerWindow?.recovery;
      const witness = value.containerWindow?.responseWitness;
      let oldestTime = value.containerWindow?.oldestTime;
      const serialized = (hashes: string, count = value.frontierCount) =>
        JSON.stringify({
          b: bindingHash(binding),
          v: value.viewId,
          ...(value.container === undefined ? {} : { c: value.container }),
          p: value.pod,
          u: value.podUid,
          r: value.restartCount,
          pr: value.previous,
          t: value.lastTime,
          // Fixed-width hashes retain every ordered occurrence without punctuation.
          h: hashes,
          i: value.issuedAt,
          // For an unknown count, keep completeness in fu. Older readers
          // ignore it, so the lower bound cannot authorize positional skips.
          fc: count === null ? undefined : value.frontierComplete,
          fn: count === null ? partialHistoryMinimum(hashes.length / 16) : count,
          fu: count === null ? value.frontierComplete === true : undefined,
          po: value.pemOpen,
          pt: value.pemAfterTime,
          // The outer t/h hold the positional baseline or advanced timed overlap.
          // Compact the additional window witness without dropping hashes.
          w:
            value.sandboxWindow === undefined
              ? undefined
              : [
                  value.sandboxWindow.since,
                  value.sandboxWindow.tailLines,
                  value.sandboxWindow.count,
                  value.sandboxWindow.seen,
                  value.sandboxWindow.hash,
                  value.sandboxWindow.total,
                ],
          // Keep the compact window tuple readable by older v2 readers.
          oe: value.containerWindow?.overlapEnd,
          ub: value.containerWindow?.unbounded ? 1 : undefined,
          sf: value.sinceTime,
          ac: value.afterCut,
          rc: recovery && [recovery.floor, recovery.hashes.join(""), recovery.clipped],
          rp: recovery?.pending && [recovery.pending.oldest, recovery.pending.count],
          rr: value.containerWindow?.responsePending ? 1 : undefined,
          rn: value.containerWindow?.responseRemaining,
          rw: witness && [witness.count, witness.depthMs, witness.hash],
          rb: value.containerWindow?.blocked,
          rf: value.containerWindow?.finalOverlapMs,
          // Older v2 readers require a clipped endpoint for rq.
          rq: value.containerWindow?.recheckOverlap && recovery?.clipped ? 1 : undefined,
          ru: value.containerWindow?.recheckOverlap && !recovery?.clipped ? 1 : undefined,
          cs: value.containerWindow?.suffix,
          mt: oldestTime,
          rd: value.containerWindow?.distinctRolls,
          rs: value.containerWindow?.distinctShiftedRolls,
          cw:
            value.containerWindow === undefined
              ? undefined
              : [
                  value.containerWindow.sinceTime,
                  value.containerWindow.tailLines,
                  value.containerWindow.count,
                  value.containerWindow.seen,
                  value.containerWindow.hash,
                  value.containerWindow.truncated,
                  value.containerWindow.baseTime,
                  value.containerWindow.baseHashes.join(""),
                  value.containerWindow.baseComplete,
                  value.containerWindow.baseCount ?? null,
                  value.containerWindow.basePositional === true ? 1 : 0,
                ],
        });
      // Never trim the pre-cut baseline. Include the compacted count fields
      // in each measurement and remove only whole hashes from the oldest end.
      let hashes = value.lastHashes.slice(-MAX_HASHES).join("");
      let json = serialized(hashes);
      // A matching hint must not displace any delivered hashes.
      if (oldestTime && Buffer.byteLength(json) > MAX_PAYLOAD_BYTES) {
        oldestTime = undefined;
        json = serialized(hashes);
      }
      while (
        value.containerWindow &&
        hashes.length > 0 &&
        Buffer.byteLength(json) > MAX_PAYLOAD_BYTES
      ) {
        hashes = hashes.slice(16);
        json = serialized(hashes, value.frontierCount ?? null);
      }
      const payload = Buffer.from(json).toString("base64url");
      return `${VERSION}.${payload}.${mac(secret, payload)}`;
    },
    decode(token: string, binding: RuntimeLogCursorBinding, now = Date.now()) {
      const parts = token.split(".");
      const legacy = parts[0] === LEGACY_VERSION;
      if (
        parts.length !== 3 ||
        (parts[0] !== VERSION && !legacy) ||
        !sameMac(parts[2]!, (legacy ? legacyMac : mac)(secret, parts[1]!))
      ) {
        return { status: "invalid" } as const;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
      } catch {
        return { status: "invalid" } as const;
      }
      const decoded = position(parsed);
      if (
        decoded === undefined ||
        (parsed as { b?: unknown }).b !== bindingHash(binding) ||
        decoded.issuedAt > now + 60_000
      ) {
        return { status: "invalid" } as const;
      }
      if (legacy) {
        // Its hashes are unkeyed and would never match: drop them and the window
        // witnesses, and expire the view rather than resume it.
        const {
          sandboxWindow: _sandbox,
          containerWindow: _container,
          frontierCount: _count,
          ...rest
        } = decoded;
        return { status: "expired", position: { ...rest, lastHashes: [] } } as const;
      }
      return now - decoded.issuedAt > RUNTIME_LOG_CURSOR_TTL_MS
        ? ({ status: "expired", position: decoded } as const)
        : ({ status: "valid", position: decoded } as const);
    },
  });
}
