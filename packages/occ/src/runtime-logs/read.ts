import type {
  AgentRuntimeLogSource,
  AgentRuntimeDescription,
  AgentRuntimeLogChunk,
  AgentRuntimeLogRequest,
  RuntimeLogLevel,
  RuntimeLogSourceId,
  RuntimeLogStream,
} from "@openclaw-enterprise/contracts";
import {
  MAX_BLOCKED_REREADS,
  MAX_RECOVERY_HASHES,
  newRuntimeLogViewId,
  RESUME_OVERLAP_SECONDS,
  RUNTIME_LOG_MAX_FRONTIER_HASHES,
  runtimeLogTimeKey,
  validRuntimeLogFrontierTime,
  type ContainerLogWindowCheckpoint,
  type RuntimeLogCursorBinding,
  type RuntimeLogCursorCodec,
  type RuntimeLogCursorPosition,
} from "./cursor.ts";
import {
  createRuntimeLogSanitizeMemo,
  runtimeLogGap,
  runtimeLogEvidence,
  sanitizeRuntimeLogChunk,
  type SanitizedRuntimeLogRecord,
} from "./sanitize.ts";

import { boundedRuntimeLogPage } from "./page-budget.ts";

type AgentRuntimeLogSourcePod = AgentRuntimeLogSource["pods"][number];
type ContainerLogLine = AgentRuntimeLogChunk["lines"][number];

export const RUNTIME_LOG_LIMIT_BYTES = 1024 * 1024;
export const RUNTIME_LOG_DEFAULT_TAIL_LINES = 200;
export const RUNTIME_LOG_MAX_TAIL_LINES = 1000;

export interface RuntimeLogQuery {
  readonly source: RuntimeLogSourceId;
  readonly pod?: string;
  readonly container?: string;
  readonly previous: boolean;
  readonly tailLines: number;
  readonly sinceSeconds?: number;
  readonly cursor?: string;
  /** Drop lines below this level; unknown-level lines, gaps and withheld counts stay. */
  readonly minLevel?: RuntimeLogMinimumLevel;
}

export type RuntimeLogMinimumLevel = Exclude<RuntimeLogLevel, "unknown">;

const LEVEL_RANK: Readonly<Record<RuntimeLogMinimumLevel, number>> = Object.freeze({
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
});

/**
 * The page with lines below `minLevel` removed. It runs after the page is read,
 * sanitized and its cursor signed, so the cursor still resumes after the last line
 * read (shown or not), and gap and withheld records are kept.
 */
export function runtimeLogPageAtLevel(
  page: RuntimeLogPage,
  minLevel: RuntimeLogMinimumLevel | undefined,
): RuntimeLogPage {
  if (minLevel === undefined || minLevel === "debug") {
    return page;
  }
  const floor = LEVEL_RANK[minLevel];
  return Object.freeze({
    ...page,
    records: Object.freeze(
      page.records.filter(
        (record) =>
          record.type !== "line" || record.level === "unknown" || LEVEL_RANK[record.level] >= floor,
      ),
    ),
  });
}

/** Audit details for one view; never message text. */
export interface RuntimeLogViewAdmission {
  readonly viewId: string;
  readonly revisionId: string;
  readonly source: RuntimeLogSourceId;
  /** Container sources only; a Sandbox view is identified by its revision. */
  readonly pod?: string;
  readonly container?: string;
  readonly previous: boolean;
  readonly tailLines: number;
}

export interface RuntimeLogPage {
  readonly revisionId: string;
  readonly source: RuntimeLogSourceId;
  readonly stream: RuntimeLogStream | null;
  readonly observedAt: string;
  readonly records: readonly SanitizedRuntimeLogRecord[];
  readonly withheld: number;
  readonly truncated: boolean;
  readonly cursor: string | null;
}

export type RuntimeLogReadFailure =
  "cursor_invalid" | "source_unavailable" | "pod_invalid" | "invalid_chunk";

export class RuntimeLogReadError extends Error {
  readonly reason: RuntimeLogReadFailure;

  constructor(reason: RuntimeLogReadFailure) {
    super(`Runtime log read failed: ${reason}.`);
    this.name = "RuntimeLogReadError";
    this.reason = reason;
  }
}

export function compareRuntimeLogTime(left: string, right: string): number {
  const a = runtimeLogTimeKey(left);
  const b = runtimeLogTimeKey(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Whether every line has a valid frontier time and the times never go backward. */
function orderedTimedLines(lines: readonly { readonly time: string | null }[]): boolean {
  return lines.every(
    (line, index) =>
      validRuntimeLogFrontierTime(line.time) &&
      (index === 0 || compareRuntimeLogTime(line.time, lines[index - 1]!.time!) >= 0),
  );
}

function validChunk(value: unknown, source: RuntimeLogSourceId): AgentRuntimeLogChunk {
  const chunk = value as AgentRuntimeLogChunk;
  if (
    chunk === null ||
    typeof chunk !== "object" ||
    chunk.stream === null ||
    typeof chunk.stream !== "object" ||
    chunk.stream.source !== source ||
    !Array.isArray(chunk.lines) ||
    chunk.lines.length > RUNTIME_LOG_MAX_TAIL_LINES + 1 ||
    typeof chunk.truncated !== "boolean" ||
    !chunk.lines.every(
      (line) =>
        line !== null &&
        typeof line === "object" &&
        typeof line.raw === "string" &&
        (line.time === null || typeof line.time === "string"),
    )
  ) {
    throw new RuntimeLogReadError("invalid_chunk");
  }
  return chunk;
}

// Only an absent count on a short legacy history can be inferred. An
// explicitly unknown count survives compaction and subsequent page cuts.
function deliveredCount(position: RuntimeLogCursorPosition | undefined) {
  if (position === undefined) {
    return 0;
  }
  const { frontierCount, lastHashes } = position;
  return frontierCount === undefined && lastHashes.length < RUNTIME_LOG_MAX_FRONTIER_HASHES
    ? lastHashes.length
    : frontierCount;
}

function containerPrefixHash(
  codec: RuntimeLogCursorCodec,
  lines: AgentRuntimeLogChunk["lines"],
  count: number,
  start = 0,
): string {
  return codec.lineHash(
    JSON.stringify(lines.slice(start, start + count).map(({ time, raw }) => [time, raw])),
  );
}

// Rounded rereads can gain or lose older rows anywhere. Sign positions in
// the recovery window, then map them back to the original delivery order.
function checkpointRows(lines: ContainerLogLine[], floor: string | null) {
  if (floor === null) {
    const identity = (index: number) => index;
    return { stable: lines, end: identity, count: identity };
  }
  const stable: ContainerLogLine[] = [];
  const ends = [0];
  const counts = [0];
  for (const [index, line] of lines.entries()) {
    if (!validRuntimeLogFrontierTime(line.time) || compareRuntimeLogTime(line.time, floor) >= 0) {
      stable.push(line);
      ends.push(index + 1);
    }
    counts.push(stable.length);
  }
  return { stable, end: (count: number) => ends[count]!, count: (end: number) => counts[end]! };
}

// Rows outside the common overlap can disappear on the next rounding of
// sinceSeconds. A partial row contributes only its time, never delivery proof.
function pendingOverlap(
  rows: readonly { line: ContainerLogLine }[],
  start: number,
  readFloor: string,
  lowerBound = -Infinity,
  partialTime: string | null = null,
) {
  const commonFloor = Date.parse(readFloor) - RESUME_OVERLAP_SECONDS * 1000;
  let oldest = commonFloor;
  let count = 0;
  function include(time: string | null) {
    if (validRuntimeLogFrontierTime(time)) {
      const stamp = Date.parse(time);
      if (stamp >= lowerBound && stamp < commonFloor) {
        oldest = Math.min(oldest, stamp);
        count++;
      }
    }
  }
  for (let i = start; i < rows.length; i++) {
    include(rows[i]!.line.time);
  }
  include(partialTime);
  return count ? { oldest, count } : undefined;
}

// The Driver filters by timestamp. Between stable rows, keep one keyed
// digest per time, including repeated occurrences. A match marks the end of
// that group's delivered prefix even if other groups round out entirely.
function trailingProgress(
  codec: RuntimeLogCursorCodec,
  lines: ContainerLogLine[],
  start: number,
  end: number,
  readFloor: string,
  prior?: ContainerLogWindowCheckpoint["recovery"],
) {
  const groups = new Map<string, string>();
  const commonFloor = Date.parse(readFloor) - RESUME_OVERLAP_SECONDS * 1000;
  let common: string | undefined;
  let matchedLast = false;
  let skip = start;
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    const time = line.time!; // Untimed rows are stable, never between anchors.
    const hash = codec.lineHash(JSON.stringify([time, line.raw, groups.get(time)]));
    if (prior?.hashes.includes(hash)) {
      skip = i + 1;
      matchedLast ||= hash === prior.hashes.at(-1);
    }
    if (Date.parse(time) >= commonFloor) {
      common = hash;
    }
    groups.delete(time);
    groups.set(time, hash);
  }
  const hashes = [...groups.values()].slice(-MAX_RECOVERY_HASHES);
  const clipped = groups.size > MAX_RECOVERY_HASHES;
  // Account for the common interval even when it was empty. A delayed
  // Driver filter can hide every witness that the planned overlap covered.
  if (clipped && (!common || !hashes.includes(common))) {
    hashes[0] = common ?? containerPrefixHash(codec, [], 0);
  }
  if (prior?.clipped && !matchedLast) {
    // No match is not proof of an empty interval. Keep the original
    // endpoint rather than signing the shorter run as fresh output.
    if (skip === start && start < end && prior.hashes[0] !== containerPrefixHash(codec, [], 0)) {
      return { skip: end, matchedLast, hashes: prior.hashes, clipped: true, gap: true };
    }
    let uncertain = skip;
    while (uncertain < end && Date.parse(lines[uncertain]!.time!) < commonFloor) {
      uncertain++;
    }
    if (uncertain > skip) {
      return {
        skip: uncertain,
        matchedLast,
        hashes: [...prior.hashes.slice(0, -2), hashes.at(-1)!, prior.hashes.at(-1)!],
        clipped: true,
        gap: true,
      };
    }
  }
  return { skip, matchedLast, hashes, clipped, gap: false };
}

// Save one digest of the entire remaining tail per shift, not individual
// trailing rows. A repeated pair inside a long window cannot prove overlap.
// Hash the raw rows only once, even for a full 1 MiB read.
function overlapDigests(
  codec: RuntimeLogCursorCodec,
  lines: AgentRuntimeLogChunk["lines"],
  seen: number,
  side: "prior" | "next",
) {
  const hashes = lines
    .slice(0, seen)
    .map(({ time, raw }) => codec.lineHash(JSON.stringify([time, raw])))
    .join("");
  const digests: string[] = [];
  let distinctRolls = 0;
  let distinctShiftedRolls = 0;
  for (let shift = 1; shift <= 8 && seen - shift >= 2; shift++) {
    const end = (seen - shift) * 16;
    if (side === "prior") {
      const suffix = hashes.slice(shift * 16);
      const bit = 1 << (shift - 1);
      if (!hashes.startsWith(suffix)) {
        distinctRolls |= bit;
      }
      // A byte cut can also expose the beginning of any longer shifted
      // overlap. Compare only whole rows using the same packed digests.
      let start = 1;
      while (start < shift && !hashes.startsWith(suffix, start * 16)) {
        start++;
      }
      if (start === shift) {
        distinctShiftedRolls |= bit;
      }
      digests.push(codec.lineHash(suffix));
    } else {
      digests.push(hashes.length >= end ? codec.lineHash(hashes.slice(0, end)) : "");
    }
  }
  return { digests, distinctRolls, distinctShiftedRolls };
}

// Any shorter overlap must be both a prefix and a suffix of the verified
// rows. A prefix table checks all lengths in linear time, even one row or
// a shift beyond the stored digests. This can only keep a gap, never skip rows.
function hasShorterOverlap(lines: AgentRuntimeLogChunk["lines"], count: number): boolean {
  const same = (a: ContainerLogLine, b: ContainerLogLine) => a.time === b.time && a.raw === b.raw;
  const borders = [0];
  let matched = 0;
  for (let index = 1; index < count; index++) {
    const line = lines[index]!;
    while (matched > 0 && !same(line, lines[matched]!)) {
      matched = borders[matched - 1]!;
    }
    if (same(line, lines[matched]!)) {
      matched++;
    }
    borders.push(matched);
  }
  return matched > 0;
}

export interface ReadRuntimeLogPageInput {
  readonly description: Readonly<AgentRuntimeDescription>;
  readonly query: RuntimeLogQuery;
  readonly codec: RuntimeLogCursorCodec;
  readonly binding: RuntimeLogCursorBinding;
  readonly signal: AbortSignal;
  readonly now?: () => number;
  /** Writes the view audit event; runs before any Driver read of log text. */
  readonly admitView: (admission: RuntimeLogViewAdmission) => Promise<void>;
  readonly readLogs: (request: AgentRuntimeLogRequest) => Promise<AgentRuntimeLogChunk>;
}

/**
 * One bounded page of one container stream: cursor validation, resume window,
 * de-duplication, gap records and sanitization. The Driver sees only Pods that
 * `describeAgentRuntime` listed for this revision.
 */
export async function readRuntimeLogPage(input: ReadRuntimeLogPageInput): Promise<RuntimeLogPage> {
  const now = input.now ?? Date.now;
  const { description, query, codec, binding } = input;
  const decoded =
    query.cursor === undefined ? undefined : codec.decode(query.cursor, binding, now());
  if (decoded?.status === "invalid") {
    throw new RuntimeLogReadError("cursor_invalid");
  }
  const sourceId = query.source;
  const source = description.sources.find(({ id }) => id === sourceId);
  if (sourceId === "sandbox" || source === undefined || source.kind !== "container") {
    throw new RuntimeLogReadError("source_unavailable");
  }
  if (query.pod !== undefined && !source.pods.some(({ name }) => name === query.pod)) {
    throw new RuntimeLogReadError("pod_invalid");
  }
  if (
    query.container !== undefined &&
    !source.pods.some(
      (pod) =>
        pod.container === query.container && (query.pod === undefined || pod.name === query.pod),
    )
  ) {
    throw new RuntimeLogReadError("pod_invalid");
  }
  const cursorPosition = decoded?.status === "valid" ? decoded.position : undefined;
  // A cursor continues only its own view: the same instance selection and Pod choice.
  // Anything else is a new view and is audited like a request without a cursor.
  const prior =
    cursorPosition !== undefined &&
    cursorPosition.previous === query.previous &&
    (query.pod === undefined || query.pod === cursorPosition.pod) &&
    (query.container === undefined || query.container === cursorPosition.container)
      ? cursorPosition
      : undefined;
  const podName = query.pod ?? prior?.pod ?? source.pods[0]?.name;
  const container = query.container ?? prior?.container;
  const matchesContainer = (pod: AgentRuntimeLogSourcePod) =>
    container === undefined || pod.container === container;
  const pod =
    source.pods.find((pod) => pod.name === podName && matchesContainer(pod)) ??
    (query.pod === undefined ? source.pods.find(matchesContainer) : undefined);
  const observedAt = new Date(now()).toISOString();
  if (pod === undefined) {
    return Object.freeze({
      revisionId: description.revisionId,
      source: query.source,
      stream: null,
      observedAt,
      records: Object.freeze([]),
      withheld: 0,
      truncated: false,
      cursor: null,
    });
  }
  const stream: RuntimeLogStream = {
    source: sourceId,
    pod: pod.name,
    podUid: pod.uid,
    container: pod.container,
    restartCount: pod.restartCount,
  };
  const leading: SanitizedRuntimeLogRecord[] = [];
  if (decoded?.status === "expired") {
    leading.push(runtimeLogGap("cursor_expired", stream));
  }
  const sameStream =
    prior !== undefined &&
    prior.pod === pod.name &&
    prior.container === pod.container &&
    prior.podUid === pod.uid &&
    prior.restartCount === pod.restartCount;
  if (prior !== undefined && !sameStream) {
    leading.push(runtimeLogGap("stream_replaced", stream));
  }
  const resume = sameStream && prior.lastTime !== null ? prior : undefined;
  const priorWindow = sameStream ? prior.containerWindow : undefined;
  const pending = priorWindow?.recovery?.pending;
  // All stable rows can fit while trailing occurrences still span pages.
  const unfinished = priorWindow?.responsePending === true || pending !== undefined;
  // An empty prefix cannot distinguish appends from a restored overlap.
  const drained =
    priorWindow !== undefined &&
    priorWindow.seen > 0 &&
    priorWindow.count === priorWindow.seen &&
    !unfinished &&
    resume !== undefined;
  // After a byte cut advance the Driver read by time, retaining the position
  // in case the same reordered rows still fill the overlap.
  // Give a cut just beyond a completed page one ordinary reread before widening.
  const advanceCut =
    (drained && priorWindow.truncated && priorWindow.responseRemaining !== 0) ||
    resume?.afterCut === true;
  // A view that has delivered no line yet (a quiet container, or an empty
  // `sinceSeconds` window) continues from its previous page, not from the whole tail:
  // cursor polls need not repeat `sinceSeconds`, and a cursor reads newer lines only.
  // The bound starts at the previous read, not the end of its page: the cursor's
  // `issuedAt` is taken before the Driver read.
  const quiet = sameStream && prior.lastTime === null ? prior : undefined;
  // A view is audited once, before its first Driver read. Cursor polls inside a
  // view are not re-audited; an expired cursor starts a new view, and so does a
  // cursor whose Pod is gone (the audit row names the Pod that is read).
  const continuesView =
    prior !== undefined && prior.pod === pod.name && prior.container === pod.container;
  const viewId = continuesView ? prior.viewId : newRuntimeLogViewId();
  if (!continuesView) {
    await input.admitView({
      viewId,
      revisionId: description.revisionId,
      source: query.source,
      pod: pod.name,
      container: pod.container,
      previous: query.previous,
      tailLines: query.tailLines,
    });
  }
  const readStartedAt = now();
  const secondsSince = (time: number, overlap = RESUME_OVERLAP_SECONDS, at = readStartedAt) =>
    Math.min(86_400, Math.max(1, Math.ceil((at - time) / 1000) + overlap));
  // A delivery bound does not require rereading the whole interval. Only an
  // active page or reordered prefix needs a fixed Driver window.
  const priorFloor = priorWindow?.unbounded
    ? null
    : (resume?.sinceTime ?? priorWindow?.recovery?.floor ?? priorWindow?.sinceTime);
  const fixedFloor =
    priorWindow !== undefined && !advanceCut
      ? (resume?.sinceTime ?? priorWindow.sinceTime)
      : undefined;
  const readSeconds =
    fixedFloor !== undefined
      ? fixedFloor === null
        ? undefined
        : secondsSince(Date.parse(fixedFloor))
      : resume !== undefined
        ? secondsSince(Date.parse(resume.lastTime!))
        : quiet !== undefined
          ? secondsSince(quiet.issuedAt)
          : query.sinceSeconds;
  // A rounded reread can bring an oversized row back before the checkpoint.
  // After three blocked polls try the ordinary overlap, then remove one second
  // per poll down to the signed floor. Keep pending evidence for the loss check.
  const retriesLeft = MAX_BLOCKED_REREADS - (priorWindow?.blocked ?? 0);
  const pendingSeconds = pending ? secondsSince(pending.oldest, 0) : 0;
  // The first fallback drops the pending extension. Its recheck retains the
  // blocked read's time, so compare absolute cutoffs, not relative seconds.
  const repeatedBound =
    prior &&
    pending &&
    retriesLeft === RESUME_OVERLAP_SECONDS &&
    readStartedAt - pendingSeconds * 1000 ===
      prior.issuedAt - secondsSince(pending.oldest, 0, prior.issuedAt) * 1000;
  const rechecking =
    priorWindow?.recheckOverlap &&
    (!unfinished || (prior?.issuedAt !== readStartedAt && !repeatedBound));
  const retryOverlap = rechecking ? RESUME_OVERLAP_SECONDS : retriesLeft;
  let sinceSeconds = readSeconds;
  if (
    priorWindow?.sinceTime &&
    retryOverlap <= RESUME_OVERLAP_SECONDS &&
    !(pending && rechecking)
  ) {
    sinceSeconds = secondsSince(
      Date.parse(priorWindow.sinceTime) - (priorWindow.finalOverlapMs ?? 0),
      retryOverlap,
    );
  } else if (pending && readSeconds !== undefined) {
    sinceSeconds = Math.max(readSeconds, pendingSeconds);
  } else if (advanceCut && priorWindow?.recovery && readSeconds !== undefined) {
    // Do not reopen an earlier obstruction. A stable anchor needs no extra
    // overlap; trailing groups can occupy the overlap plus one rounded second.
    const margin = priorWindow.recovery.hashes.length ? RESUME_OVERLAP_SECONDS + 1 : 0;
    sinceSeconds = Math.min(readSeconds, secondsSince(Date.parse(priorWindow.sinceTime!), margin));
  }
  const chunk = validChunk(
    await input.readLogs({
      source: sourceId,
      pod: pod.name,
      podUid: pod.uid,
      container: pod.container,
      previous: query.previous,
      tailLines: query.tailLines,
      ...(sinceSeconds === undefined ? {} : { sinceSeconds }),
      limitBytes: RUNTIME_LOG_LIMIT_BYTES,
      signal: input.signal,
    }),
    sourceId,
  );
  const observedStream: RuntimeLogStream = {
    source: sourceId,
    pod: pod.name,
    podUid:
      typeof chunk.stream.podUid === "string" && /^[A-Za-z0-9-]{1,64}$/.test(chunk.stream.podUid)
        ? chunk.stream.podUid
        : pod.uid,
    container: pod.container,
    restartCount:
      Number.isSafeInteger(chunk.stream.restartCount) && chunk.stream.restartCount! >= 0
        ? chunk.stream.restartCount!
        : pod.restartCount,
  };
  // The Driver re-reads the Pod after the log read; a changed instance means the
  // lines may span two containers.
  const replacedDuringRead =
    observedStream.podUid !== pod.uid || observedStream.restartCount !== pod.restartCount;
  if (
    replacedDuringRead &&
    !leading.some((record) => record.type === "gap" && record.reason === "stream_replaced")
  ) {
    leading.push(runtimeLogGap("stream_replaced", observedStream));
  }
  // The byte limit cuts the final line; a partial line may end inside a token.
  const fetchedLines = chunk.truncated ? chunk.lines.slice(0, -1) : chunk.lines;
  // Masking and withholding depend on the entire complete fetch, even when
  // the time bound or a page cut excludes a row from delivery.
  const evidence = runtimeLogEvidence(fetchedLines);
  // The request used the described instance. Neither its time bound nor its
  // checkpoint applies if the Driver observed a replacement during the read.
  const checkpoint = replacedDuringRead ? undefined : priorWindow;
  const originalFloor = replacedDuringRead ? undefined : priorFloor;
  const fixedWindow = !replacedDuringRead && fixedFloor !== undefined;
  let windowSinceTime = fixedWindow
    ? fixedFloor
    : sinceSeconds === undefined
      ? null
      : new Date(readStartedAt - sinceSeconds * 1000).toISOString();
  // Relative seconds can round the next read outward. Canonicalize the observed
  // window before hashing/counting it so earlier rows cannot cause a false reset.
  // The initial floor must also retain every timestamp the backend actually read,
  // even when its clock differs from OCC's.
  if (!fixedWindow && windowSinceTime !== null) {
    for (const line of fetchedLines) {
      if (
        validRuntimeLogFrontierTime(line.time) &&
        compareRuntimeLogTime(line.time, windowSinceTime) < 0
      ) {
        windowSinceTime = line.time;
      }
    }
  }
  // An outward rounding on a later cut does not make the extra rows stable.
  const stableFloor = checkpoint?.recovery ? checkpoint.sinceTime : originalFloor;
  if (stableFloor && windowSinceTime && compareRuntimeLogTime(stableFloor, windowSinceTime) > 0) {
    windowSinceTime = stableFloor;
  }
  // Verify a recovery page across a changed byte cut. The pending time
  // hint controls the read bound, not whether its signed rows can match.
  const canMatch =
    checkpoint !== undefined &&
    (drained ||
      (checkpoint.tailLines === query.tailLines &&
        (checkpoint.truncated === chunk.truncated || checkpoint.recovery !== undefined)));
  // Index progress within the query, but look up evidence by fetched position.
  const completeLines: ContainerLogLine[] = [];
  let eligible: { line: ContainerLogLine; index: number; sourceIndex: number }[] = [];
  for (const [sourceIndex, line] of fetchedLines.entries()) {
    if (
      originalFloor != null &&
      validRuntimeLogFrontierTime(line.time) &&
      compareRuntimeLogTime(line.time, originalFloor) < 0
    ) {
      continue;
    }
    eligible.push({ line, index: completeLines.length, sourceIndex });
    completeLines.push(line);
  }
  const afterCut = advanceCut || chunk.truncated || checkpoint?.recovery !== undefined;
  const recoveryFloor =
    afterCut &&
    originalFloor &&
    windowSinceTime &&
    compareRuntimeLogTime(originalFloor, windowSinceTime) < 0
      ? originalFloor
      : undefined;
  // Match in the coordinates that signed the prefix and its trailing groups.
  // A second byte cut can promote those groups into the next stable window.
  const nextFloor = recoveryFloor ? windowSinceTime : null;
  const signedFloor = checkpoint?.recovery ? checkpoint.sinceTime : nextFloor;
  const matched = checkpointRows(completeLines, signedFloor);
  const { stable } = matched;
  // Returning from a moving overlap to the original window can prepend older
  // history. Skip it only if the entire previously seen prefix still matches.
  const matchFloor =
    canMatch && (resume?.sinceTime !== undefined || checkpoint.unbounded)
      ? checkpoint.sinceTime
      : null;
  const afterHistory =
    matchFloor === null
      ? 0
      : completeLines.findIndex(
          ({ time }) =>
            !validRuntimeLogFrontierTime(time) || compareRuntimeLogTime(time, matchFloor) >= 0,
        );
  // Try the signed prefix itself before allowing for prepended history.
  const starts = afterHistory > 0 ? [0, afterHistory] : [0];
  // Kubelet applies sinceSeconds after transit. Restored history must
  // predate the original overlap, even when later appends are older.
  // A signed minimum can locate the prefix even when history fills the tail.
  // Still verify every row of the prefix and check for a competing roll below.
  if (
    matchFloor !== null &&
    checkpoint &&
    drained &&
    !afterCut &&
    !checkpoint.truncated &&
    checkpoint.seen >= 2 &&
    (checkpoint.oldestTime !== undefined || chunk.lines.length < query.tailLines) &&
    completeLines.length > checkpoint.seen
  ) {
    // Older or space-constrained cursors only have the last delivery.
    // Keep the stricter check for those cursors before skipping history.
    const oldest = checkpoint.oldestTime;
    const bound = oldest ?? resume.lastTime!;
    let latest = matchFloor;
    const start = completeLines.findIndex(({ time }) => {
      if (!validRuntimeLogFrontierTime(time) || compareRuntimeLogTime(time, bound) >= 0) {
        return true;
      }
      if (compareRuntimeLogTime(time, latest) > 0) {
        latest = time;
      }
      return false;
    });
    if (
      start > Math.max(0, afterHistory) &&
      start + checkpoint.seen <= completeLines.length &&
      (oldest !== undefined ||
        completeLines
          .slice(start, start + checkpoint.seen)
          .every(
            ({ time }) =>
              validRuntimeLogFrontierTime(time) && compareRuntimeLogTime(time, latest) > 0,
          ))
    ) {
      starts.push(start);
    }
  }
  // During pagination a delayed filter can hide rows *inside* the
  // requested overlap. Try the end-aligned block as well. Its length
  // only selects a candidate. The signed hash must still match.
  const pendingOverlapRead = matchFloor !== null && !drained && !afterCut;
  if (pendingOverlapRead && checkpoint && stable.length > checkpoint.seen) {
    starts.push(stable.length - checkpoint.seen);
  }
  const matchedStart =
    canMatch && (checkpoint.seen > 0 || completeLines.length === 0)
      ? starts.find(
          (start) =>
            start + checkpoint.seen <= stable.length &&
            checkpoint.hash === containerPrefixHash(codec, stable, checkpoint.seen, start),
        )
      : undefined;
  // Only an exact suffix at the start of the tail proves overlap. A match
  // occurring later cannot vouch for intervening rows.
  let rolled = 0;
  let distinctRoll = false;
  if (matchedStart !== 0 && drained && checkpoint?.suffix !== undefined) {
    const { digests } = overlapDigests(codec, stable, checkpoint.seen, "next");
    for (const [index, hash] of digests.entries()) {
      if (hash !== "" && hash === checkpoint.suffix.slice(index * 16, (index + 1) * 16)) {
        // The longest verified overlap avoids replay, even if it is ambiguous.
        rolled = checkpoint.seen - index - 1;
        // Legacy masks checked only shift zero, sufficient for a one-row roll.
        const proven = (checkpoint.distinctRolls ?? 0) & (checkpoint.distinctShiftedRolls ?? 1);
        distinctRoll = (proven & (1 << index)) !== 0;
        break;
      }
    }
  }
  // A roll can leave a suffix before a fresh copy of the whole prefix.
  // Restored history may precede that suffix too. Any surviving suffix
  // must end with the last delivered row. Without a proven roll, replay
  // with a gap if that row appears anywhere before the verified copy.
  let ambiguousRestore = false;
  if (
    matchedStart !== undefined &&
    matchedStart > 0 &&
    checkpoint &&
    checkpoint.seen > 0 &&
    !afterCut &&
    !checkpoint.truncated &&
    !rolled
  ) {
    const last = stable[matchedStart + checkpoint.seen - 1]!;
    // A delayed filter can hide a backdated append before the block.
    // A pending page still carries the original filter baseline, even
    // if the filter hid that delivery too. Check its hash in the consumed
    // part before skipping anything. Unread rows prove no delivery.
    const before = checkpoint.baseTime;
    const priorHash = checkpoint.baseHashes.at(-1);
    ambiguousRestore =
      before === null ||
      !stable
        .slice(matchedStart, matchedStart + checkpoint.count)
        .some(
          ({ time, raw }) =>
            time === before && (priorHash === undefined || codec.lineHash(raw) === priorHash),
        ) ||
      stable
        .slice(0, matchedStart)
        .some(
          ({ time, raw }) =>
            (time === last.time && raw === last.raw) ||
            (validRuntimeLogFrontierTime(time) && compareRuntimeLogTime(time, before) >= 0),
        );
  }
  const checkpointValid = canMatch && matchedStart !== undefined && !rolled && !ambiguousRestore;
  // A wider read can prepend history before the verified prefix. Keep its
  // original match floor even when a shorter tail temporarily hides that
  // history. The delivery bound still applies to every row after the prefix.
  const keepOverlap = checkpointValid && matchFloor !== null && !advanceCut && !chunk.truncated;
  if (keepOverlap) {
    windowSinceTime = matchFloor;
  }
  let prefixStart = checkpointValid ? matchedStart : 0;
  if (prefixStart > 0 && (checkpoint?.unbounded || keepOverlap)) {
    completeLines.splice(0, prefixStart);
    eligible = eligible.slice(prefixStart).map((row, index) => ({ ...row, index }));
    prefixStart = 0;
  }
  const checkpointLost = checkpoint !== undefined && !checkpointValid;
  const skipped = checkpointValid ? prefixStart + checkpoint.count : rolled;
  const boundary = matched.end(skipped);
  const edge = checkpointValid || rolled ? checkpoint?.recovery : undefined;
  const beforeNextStable = (count: number) =>
    count < stable.length ? matched.end(count + 1) - 1 : completeLines.length;
  const stop = beforeNextStable(skipped);
  const matchedEdge =
    edge && checkpoint?.sinceTime && edge.hashes.length > 0
      ? trailingProgress(codec, completeLines, boundary, stop, checkpoint.sinceTime, edge)
      : undefined;
  // A shorter retry can hide even the common witness. Do not treat the
  // unverified trailing run as new. Recheck at normal overlap before a new
  // stable row can move past it, without resetting the blocked-read budget.
  const narrowed =
    retryOverlap < RESUME_OVERLAP_SECONDS ||
    (sinceSeconds !== undefined && sinceSeconds < pendingSeconds);
  const hiddenTail = narrowed && edge?.clipped === true && matchedEdge?.matchedLast === false;
  const skip = hiddenTail ? stop : (matchedEdge?.skip ?? boundary);
  // Even an ordinary filter can run late. The first new stable row and
  // everything after it cannot account for the signed unread remainder.
  const signedEnd = checkpointValid ? prefixStart + checkpoint.seen : stable.length;
  const signedRemaining = checkpointValid ? checkpoint.responseRemaining : undefined;
  const witness = checkpointValid ? checkpoint.responseWitness : undefined;
  // A wider read can restore older history anywhere in the page. Keep it
  // in delivery order but compare only rows in the original unread span.
  const witnessFloor =
    witness && checkpoint?.sinceTime
      ? new Date(Date.parse(checkpoint.sinceTime) - witness.depthMs).toISOString()
      : null;
  const observed = checkpointRows(completeLines, witnessFloor);
  const expectedEnd = observed.count(skip) + (signedRemaining ?? 0);
  const missingRows = expectedEnd > observed.count(beforeNextStable(signedEnd));
  // A trailing append can replace exactly as many rows as the filter hid.
  // Include the consumed prefix after a partial delivery, not later appends.
  const changedRows =
    witness !== undefined &&
    !missingRows &&
    (expectedEnd < witness.count ||
      containerPrefixHash(codec, observed.stable, witness.count, expectedEnd - witness.count) !==
        witness.hash);
  // Narrower reads also need a recheck when coverage cannot be proved.
  const hiddenResponse =
    narrowed &&
    unfinished &&
    (!checkpointValid ||
      signedRemaining === undefined ||
      completeLines.length > matched.end(signedEnd) ||
      missingRows ||
      changedRows);
  const recheckOverlap =
    retriesLeft > 0 &&
    !priorWindow?.recheckOverlap &&
    (hiddenResponse || (hiddenTail && !chunk.truncated));
  // A cut can hide the end of a delivered timestamp group even after all
  // stable rows. Once its last digest matches, later occurrences are new.
  const cutLine = chunk.truncated ? chunk.lines.at(-1) : undefined;
  const retryableCut =
    chunk.truncated &&
    !recheckOverlap &&
    retriesLeft > 0 &&
    checkpoint?.recovery !== undefined &&
    checkpoint.tailLines === query.tailLines;
  const earlierCut =
    retryableCut &&
    (cutLine?.time === null ||
      (validRuntimeLogFrontierTime(cutLine?.time) &&
        compareRuntimeLogTime(cutLine.time, checkpoint.sinceTime!) < 0));
  const trailingCut = earlierCut && checkpointValid && skipped === stable.length;
  // A cut can explain a short prefix only if the time filter reached the
  // unread span. A timestamp at or before its floor proves that, even on
  // the cut row. Empty cuts still use the blocked-read budget below.
  const partialPrefix =
    earlierCut &&
    signedEnd === stable.length &&
    (skip === completeLines.length ||
      (witnessFloor !== null &&
        chunk.lines.some(
          ({ time }) =>
            validRuntimeLogFrontierTime(time) && compareRuntimeLogTime(time, witnessFloor) <= 0,
        )));
  const shortResponse = changedRows || (missingRows && !partialPrefix);
  const interruptedPage = earlierCut && checkpointValid && unfinished && !shortResponse;
  // A wider request is not proof of coverage. Only an uncut reread of
  // just the signed stable rows can fall back to the lost-overlap gap.
  const lostOverlap =
    !chunk.truncated &&
    sinceSeconds !== readSeconds &&
    matchedEdge === undefined &&
    signedEnd === completeLines.length;
  const crossesGap =
    checkpoint?.blocked === undefined &&
    ((shortResponse && !lostOverlap) ||
      (!chunk.truncated && matchedEdge?.gap && stop < completeLines.length));
  // A short cut proves no roll if it can also begin a longer overlap.
  const blocked =
    crossesGap ||
    (retryableCut && stable.length < checkpoint.seen && (!distinctRoll || earlierCut)) ||
    (trailingCut && matchedEdge?.matchedLast === false) ||
    (interruptedPage && skip === completeLines.length);
  if (
    prior &&
    checkpoint &&
    (blocked ||
      recheckOverlap ||
      (checkpoint.count > 0 && !chunk.truncated && completeLines.length === 0))
  ) {
    input.signal.throwIfAborted();
    // If the recheck also hits the obstruction, reserve one whole second
    // for rounding. The final poll can still recover rows newer than the cut.
    const finalOverlapMs =
      blocked &&
      retriesLeft === 1 &&
      checkpoint.recheckOverlap &&
      checkpoint.responsePending &&
      checkpoint.sinceTime &&
      validRuntimeLogFrontierTime(cutLine?.time)
        ? Math.max(
            0,
            Math.min(
              RESUME_OVERLAP_SECONDS * 1000,
              Date.parse(checkpoint.sinceTime) - Date.parse(cutLine.time) - 1000,
            ),
          )
        : undefined;
    // An empty last attempt can mean the obstruction rolled off the tail.
    // Keep the delivery position, but let the next poll use its normal range.
    const { blocked: _blocked, finalOverlapMs: _overlap, ...position } = checkpoint;
    const release = retriesLeft === 0 && !chunk.truncated && completeLines.length === 0;
    return boundedRuntimeLogPage(0, () =>
      Object.freeze({
        revisionId: description.revisionId,
        source: query.source,
        stream: Object.freeze(observedStream),
        observedAt,
        records: Object.freeze(chunk.truncated ? [runtimeLogGap("truncated", observedStream)] : []),
        withheld: 0,
        truncated: chunk.truncated,
        cursor: codec.encode(binding, {
          ...prior,
          containerWindow: {
            ...(release ? position : checkpoint),
            ...(blocked ? { blocked: (checkpoint.blocked ?? 0) + 1 } : {}),
            ...(finalOverlapMs === undefined ? {} : { finalOverlapMs }),
            recheckOverlap,
          },
          issuedAt: recheckOverlap && unfinished ? prior.issuedAt : readStartedAt,
        }),
      }),
    );
  }
  // A drained window has no outstanding suffix. Even when the tail rolls to a
  // single timestamp, its delivered hashes can still identify overlapping rows.
  const recoverDelivered =
    checkpointLost &&
    prior?.lastTime != null &&
    (drained ||
      (checkpoint.tailLines === query.tailLines &&
        completeLines.some(
          (line) => line.time !== null && compareRuntimeLogTime(line.time, prior.lastTime!) !== 0,
        )));
  const baseline =
    checkpoint === undefined || recoverDelivered
      ? prior
      : {
          ...prior!,
          // A time without pre-cut hashes witnesses continuity only.
          // It must never filter out undelivered rows on a later page.
          lastTime: checkpoint.baseHashes.length ? checkpoint.baseTime : null,
          lastHashes: checkpoint.baseHashes,
          frontierComplete: checkpoint.baseComplete,
          frontierCount: checkpoint.baseCount ?? null,
        };
  // Apply the old time filter only to the original window. A matching
  // nonempty prefix proves later rows were appended, even across more cuts.
  let overlapEnd = checkpointValid
    ? matched.end(prefixStart + (checkpoint.overlapEnd ?? checkpoint.seen))
    : completeLines.length;
  const dedupResume =
    sameStream &&
    !replacedDuringRead &&
    !rolled &&
    !ambiguousRestore &&
    !(checkpointValid && drained) &&
    baseline?.lastTime != null
      ? baseline
      : undefined;
  const positions = signedFloor === nextFloor ? matched : checkpointRows(completeLines, nextFloor);
  const nextStable = positions.stable;
  const windowHash = containerPrefixHash(codec, nextStable, nextStable.length);
  // Compute once outside page fitting. Never move the Driver or delivery
  // floor to the observed minimum: later appends can be older still.
  // Preserve the original anchor through verified appends: a later row
  // can even predate the history that was cut from the first response.
  let oldestTime = keepOverlap ? checkpoint.oldestTime : undefined;
  if (!oldestTime && !afterCut && windowSinceTime !== null && nextStable.length >= 2) {
    const original = keepOverlap ? nextStable.slice(0, checkpoint.seen) : nextStable;
    for (const { time } of original) {
      if (!validRuntimeLogFrontierTime(time)) {
        oldestTime = undefined;
        break;
      }
      if (oldestTime === undefined || compareRuntimeLogTime(time, oldestTime) < 0) {
        oldestTime = time;
      }
    }
  }
  // Only retain a delivery bound witnessed in the signed window. A
  // different row at the same timestamp cannot establish continuity.
  // A shorter verified suffix can also witness the last delivery.
  // Rows appended after that suffix cannot supply this evidence.
  const delivery = rolled ? resume : dedupResume;
  const beforeOverlap =
    keepOverlap && !checkpoint.baseHashes.length
      ? checkpoint.baseTime
      : !afterCut &&
          delivery?.lastTime != null &&
          nextStable.some(
            ({ time, raw }, index) =>
              (!rolled || index < rolled) &&
              time === delivery.lastTime &&
              codec.lineHash(raw) === delivery.lastHashes.at(-1),
          )
        ? delivery.lastTime
        : null;
  const untimedPrefix = completeLines.every(({ time }) => time === null);
  // A line longer than the byte limit fills the page alone; its leading time is intact.
  const earliest =
    (fetchedLines.length === 0 ? chunk.lines : completeLines).find((line) => line.time !== null)
      ?.time ?? null;
  // A full tail since a quiet view's previous read may have dropped its oldest lines.
  // A byte-cut page counts as full: the Driver cuts after applying the tail.
  if (
    quiet !== undefined &&
    checkpoint === undefined &&
    !replacedDuringRead &&
    (chunk.lines.length >= query.tailLines || chunk.truncated) &&
    earliest !== null
  ) {
    leading.push(runtimeLogGap("window_exceeded", observedStream, earliest));
  }
  const dedupResumeCount = deliveredCount(dedupResume);
  // Whether this read skipped the frontier's delivered lines by position.
  let positional = false;
  let ambiguousStep = false;
  // Whether de-duplication withheld a frontier line it could not prove delivered.
  let frontierAmbiguous = false;
  // Delivered occurrences per frontier hash that this read has not matched yet.
  const frontierHashes = new Map<string, number>();
  if (dedupResume !== undefined && !replacedDuringRead) {
    const lastTime = dedupResume.lastTime!;
    // The hashes cover every line delivered at `lastTime` only while the count fits.
    const fullHistory = dedupResumeCount === dedupResume.lastHashes.length;
    const complete = dedupResume.frontierComplete === true && fullHistory;
    for (const hash of dedupResume.lastHashes) {
      frontierHashes.set(hash, (frontierHashes.get(hash) ?? 0) + 1);
    }
    // The overlap re-reads the last delivered line unless the tail dropped it. The
    // Driver applies the tail before its byte cut, so a cut page may hold fewer than
    // `tailLines` lines and still have lost the lines before it.
    if (
      (chunk.lines.length >= query.tailLines || chunk.truncated) &&
      earliest !== null &&
      compareRuntimeLogTime(earliest, lastTime) > 0
    ) {
      leading.push(runtimeLogGap("window_exceeded", observedStream, earliest));
    }
    // A complete frontier delivered its timestamp group from the group's first line,
    // in log order. When this read also holds the group's first line (it starts
    // earlier, or is a short uncut page) and its timed lines are in order through
    // that time, the first `dedupResumeCount` lines at `lastTime` are the delivered ones
    // whatever their text, so a group larger than the hash history neither replays
    // nor hides later lines. The remembered hashes must match the end of that run;
    // otherwise hashes decide, as below.
    let groupEnd = -1;
    let occurrences = 0;
    for (const [index, line] of completeLines.slice(0, overlapEnd).entries()) {
      if (line.time !== null && compareRuntimeLogTime(line.time, lastTime) === 0) {
        groupEnd = index;
        // A later recurrence after a clock step must not invalidate a
        // matching delivered group at the start of this continuation.
        occurrences++;
        if (checkpoint === undefined && occurrences === dedupResumeCount) {
          break;
        }
      }
    }
    const timed = completeLines.slice(0, groupEnd + 1).filter((line) => line.time !== null);
    const group = timed.filter((line) => compareRuntimeLogTime(line.time!, lastTime) === 0);
    // A full tail can start at the delivered frontier and then step back.
    // Only the entire remembered group, in order at the head, can anchor it.
    const steppedAtFrontier =
      checkpoint === undefined &&
      (chunk.truncated || chunk.lines.length >= query.tailLines) &&
      earliest !== null &&
      compareRuntimeLogTime(earliest, lastTime) === 0 &&
      completeLines.some(
        ({ time }) =>
          validRuntimeLogFrontierTime(time) && compareRuntimeLogTime(time, lastTime) < 0,
      );
    positional =
      dedupResume.frontierComplete === true &&
      dedupResumeCount != null &&
      group.length >= dedupResumeCount &&
      ((earliest !== null && compareRuntimeLogTime(earliest, lastTime) < 0) ||
        (chunk.lines.length < query.tailLines && !chunk.truncated) ||
        (steppedAtFrontier &&
          !chunk.truncated &&
          fullHistory &&
          groupEnd + 1 === dedupResumeCount &&
          !hasShorterOverlap(completeLines, dedupResumeCount)) ||
        // A matching checkpoint retains positional proof from the original
        // window across growth and subsequent cuts, without inferring it anew.
        (checkpointValid && checkpoint.basePositional === true)) &&
      orderedTimedLines(timed) &&
      dedupResume.lastHashes.every(
        (hash, index) =>
          codec.lineHash(group[dedupResumeCount - dedupResume.lastHashes.length + index]!.raw) ===
          hash,
      );
    ambiguousStep = steppedAtFrontier && !positional;
    let groupIndex = 0;
    eligible = eligible.filter(({ line, index }) => {
      if (index >= overlapEnd || line.time === null) {
        return true;
      }
      const order = compareRuntimeLogTime(line.time, lastTime);
      if (order !== 0) {
        return order > 0;
      }
      if (positional) {
        groupIndex += 1;
        // The first continuation can itself contain a clock step. Once the
        // complete delivered group matches by position, later rows are new.
        if (checkpoint === undefined && groupIndex === dedupResumeCount) {
          overlapEnd = index + 1;
        }
        return groupIndex > dedupResumeCount!;
      }
      // Equal text at the frontier can be a new occurrence. Consume only the
      // occurrences delivered before this poll, including repeated hashes.
      const hash = codec.lineHash(line.raw);
      const count = frontierHashes.get(hash) ?? 0;
      if (count === 0) {
        // An incomplete tail or full cursor may have omitted earlier copies, and a
        // full history forgot earlier delivered text. Neither can establish a new
        // occurrence until time advances.
        const fresh = complete || (fullHistory && !frontierHashes.has(hash));
        frontierAmbiguous ||= !fresh;
        return fresh;
      }
      frontierHashes.set(hash, count - 1);
      return false;
    });
  }
  // An ordered window covers the frontier if it starts earlier and every
  // withheld occurrence at the frontier was already delivered.
  const recoveredFrontier =
    recoverDelivered &&
    // Covering the last timestamp cannot account for rows restored
    // before a partially delivered overlap that no longer matches.
    !pendingOverlapRead &&
    dedupResume !== undefined &&
    !frontierAmbiguous &&
    (positional ||
      (frontierHashes.size > 0 && [...frontierHashes.values()].every((count) => count === 0))) &&
    completeLines.length > 0 &&
    orderedTimedLines(completeLines) &&
    compareRuntimeLogTime(completeLines[0]!.time!, dedupResume.lastTime!) < 0;
  // Both proofs cover only complete rows. A prior Driver cut can leave an
  // undelivered partial row below the new read bound, even on a unique roll.
  const recoveryCoversWindow =
    checkpoint?.truncated === false &&
    chunk.lines.length < query.tailLines &&
    !chunk.truncated &&
    (recoveredFrontier || (rolled > 0 && !hasShorterOverlap(stable, rolled)));
  // A matching prefix proves only the complete rows. A narrower reread
  // can clear the byte cut by excluding the partial row altogether.
  const priorCutGap = checkpointValid && checkpoint.truncated && !chunk.truncated;
  const remaining = skip ? eligible.filter(({ index }) => index >= skip) : eligible;
  // Extra history from widening the read cannot account for missing rows.
  const returned =
    pending && checkpoint?.sinceTime
      ? pendingOverlap(remaining, 0, checkpoint.sinceTime, pending.oldest)
      : undefined;
  const lostPending =
    pending &&
    checkpoint !== undefined &&
    (!returned || returned.count < pending.count || returned.oldest > pending.oldest);
  if (
    (ambiguousStep ||
      (rolled > 0 && matchedStart !== undefined) ||
      priorCutGap ||
      (checkpoint !== undefined && narrowed) ||
      lostPending ||
      shortResponse ||
      matchedEdge?.gap ||
      (checkpointLost && !recoveryCoversWindow)) &&
    !leading.some((record) => record.type === "gap" && record.reason === "window_exceeded")
  ) {
    leading.push(runtimeLogGap("window_exceeded", observedStream, earliest));
  }
  // A cut after the last unread row does not leave the response open.
  // Restored older rows add to the total, not to progress through the old page.
  // A verified partial cut can hide the entire time hint. Keep the signed
  // remainder unless the count would declare the missing rows drained.
  const owed = interruptedPage ? checkpoint.responseRemaining : 0;
  const older =
    owed && windowSinceTime ? (pendingOverlap(remaining, 0, windowSinceTime)?.count ?? 0) : 0;
  const restored = Math.max(0, older - (pending?.count ?? 0));
  const responseSize =
    owed === undefined ||
    (interruptedPage && lostPending && owed + restored <= remaining.length) ||
    owed + restored > RUNTIME_LOG_MAX_TAIL_LINES + 1
      ? undefined
      : Math.max(remaining.length, owed + restored);
  const progressResume = checkpointValid || rolled || ambiguousRestore ? resume : dedupResume;
  const progressCount = deliveredCount(progressResume);
  // Each build sanitizes a prefix of the same remaining rows.
  const memo = createRuntimeLogSanitizeMemo();
  return boundedRuntimeLogPage(remaining.length, (end) => {
    input.signal.throwIfAborted();
    const selected = remaining.slice(0, end);
    const delivered = selected.map(({ line }) => line);
    const pageCut = end < remaining.length;
    const responseRemaining = responseSize === undefined ? undefined : responseSize - end;
    const responsePending = responseRemaining === undefined || responseRemaining > 0;
    // A resumed read starts RESUME_OVERLAP_SECONDS (plus up to one second of rounding)
    // before the newest delivered line. When the overlap and the next line do not fit in
    // the byte limit (typically one line longer than 1 MiB), the read delivers nothing
    // new and the cursor never moves. `stalledAt` is that cut line's time, set only when
    // every poll re-reads the same lines: each complete line is inside the overlap every
    // read covers, including an earlier cut line after a clock step. Once the
    // entire prefix is older than where a poll from this read starts
    // (overlap plus one second of rounding), drop the frontier and continue in the form
    // a fresh view already takes after one oversized line: no delivered time, reading
    // from this read (`issuedAt`). There is no cursor format change. Bounded costs:
    // - the lines logged after the cut line until this read are lost (no read could
    //   reach them past the limit); the window_exceeded gap says so;
    // - a carried PEM context keeps no delivered frontier (`pemAfterTime` null), so an
    //   open block cannot close and a later BEGIN stays open for the rest of the view:
    //   more masking, never less;
    // - the new read has no time de-duplication, so kubelet clock skew behind OCC by
    //   more than the guard can re-deliver lines near the old frontier;
    // - until the entire prefix is past the guard the view stays put.
    const overlapStart =
      resume === undefined ? 0 : Date.parse(resume.lastTime!) - RESUME_OVERLAP_SECONDS * 1000;
    const stalledAt =
      resume !== undefined &&
      !replacedDuringRead &&
      delivered.every((line) => line.time === null) &&
      completeLines.every((line) => line.time === null || Date.parse(line.time) >= overlapStart) &&
      validRuntimeLogFrontierTime(cutLine?.time) &&
      Date.parse(cutLine.time) >= overlapStart
        ? cutLine.time
        : undefined;
    // Resetting while a later delivered row is still in the next quiet read
    // would replay it, even if the partial row is already old enough to skip.
    const skipBefore = readStartedAt - (RESUME_OVERLAP_SECONDS + 1) * 1000;
    const skipStalled =
      stalledAt !== undefined &&
      Date.parse(stalledAt) < skipBefore &&
      completeLines.every(({ time }) => time === null || Date.parse(time) < skipBefore);
    // Context belongs AFTER the authenticated delivered frontier, never before the
    // fetched overlap. Hashes and equal timestamps cannot prove a new closing line.
    const pemPrior =
      sameStream && !replacedDuringRead && prior.pemOpen !== undefined ? prior : undefined;
    // Locate the consumed prefix by the actual subsequence retained above, not by
    // hashes. Validate ordering only through the last delivered line: future fetched
    // lines must neither close context nor advance its persistent frontier.
    const prefixEnd = end === 0 ? skip : remaining[end - 1]!.index + 1;
    const consumed = pageCut ? prefixEnd : completeLines.length;
    const prefix = completeLines.slice(0, prefixEnd);
    const ordered = orderedTimedLines(prefix);
    // A roll can remove the only out-of-order row. Keep its signed position
    // through quiet polls, but release it once ordered time advances again.
    const last = [...delivered].reverse().find((line) => line.time !== null);
    const orderedAdvance =
      ordered &&
      last !== undefined &&
      resume?.lastTime != null &&
      compareRuntimeLogTime(last.time!, resume.lastTime) > 0;
    const followPosition =
      ambiguousStep ||
      (!orderedAdvance && (rolled > 0 || (checkpointValid && checkpoint.suffix !== undefined))) ||
      (!ordered &&
        !orderedTimedLines(prefix.filter((line) => validRuntimeLogFrontierTime(line.time))));
    const retainCheckpoint =
      !skipStalled &&
      (responsePending ||
        followPosition ||
        (checkpoint !== undefined &&
          (!chunk.truncated || untimedPrefix) &&
          (eligible.some(({ line }) => line.time === null) ||
            (remaining.length === 0 && (checkpointValid || completeLines.length === 0)))));
    // Uncertain chronology also applies when BEGIN is first observed in this page.
    // Without this guard, an older/null-time END could close it before any signed
    // context exists, leaving a false closed state that later polls cannot repair.
    const canClose = !ordered
      ? delivered.map(() => false)
      : pemPrior === undefined
        ? undefined
        : delivered.map(
            (line) =>
              pemPrior.pemAfterTime != null &&
              line.time !== null &&
              compareRuntimeLogTime(line.time, pemPrior.pemAfterTime) > 0,
          );
    const sanitized = sanitizeRuntimeLogChunk(
      {
        stream: observedStream,
        lines: delivered,
        truncated: false,
      },
      {
        open: pemPrior?.pemOpen,
        canClose,
        evidence: selected.map(({ sourceIndex }) => evidence.masks.get(sourceIndex)),
        withheld: selected.map(({ sourceIndex }) => evidence.withheld.get(sourceIndex)),
      },
      memo,
    );
    let pemAfterTime = pemPrior?.pemAfterTime ?? null;
    if (delivered.length > 0) {
      if (!ordered || (pemPrior !== undefined && pemPrior.pemAfterTime === null)) {
        // A later timestamped page cannot reconstruct an unknown boundary.
        pemAfterTime = null;
      } else {
        const deliveredTime = delivered.at(-1)!.time!;
        if (pemAfterTime === null || compareRuntimeLogTime(deliveredTime, pemAfterTime) > 0) {
          pemAfterTime = deliveredTime;
        }
      }
    }
    if (skipStalled) {
      pemAfterTime = null;
    }
    const truncated = chunk.truncated || pageCut;
    const leadingWindowGap = leading.some(
      (record) => record.type === "gap" && record.reason === "window_exceeded",
    );
    // Closing a full checkpoint cannot establish that identical tail rolling
    // retained every occurrence; preserve its gap on the final delivered page.
    const checkpointGap =
      !skipStalled &&
      (pageCut ||
        (checkpoint !== undefined && !drained) ||
        (retainCheckpoint && !followPosition)) &&
      (completeLines.length >= query.tailLines || chunk.truncated) &&
      !leadingWindowGap;
    // Frontier lines withheld above because de-duplication could not prove them
    // delivered can never be read once this page moves the frontier past their
    // time: they may have been new. Date that possible loss at the old frontier.
    // A continuation page whose cursor already moved past it reported it already.
    const frontierDropped =
      frontierAmbiguous &&
      !skipStalled &&
      !leadingWindowGap &&
      !checkpointGap &&
      last !== undefined &&
      progressResume?.lastTime != null &&
      compareRuntimeLogTime(progressResume.lastTime, dedupResume!.lastTime!) === 0 &&
      compareRuntimeLogTime(last.time!, dedupResume!.lastTime!) > 0;
    const records = [
      // The skip's own gap replaces a window_exceeded gap dated at the same cut line.
      ...(skipStalled
        ? leading.filter((record) => record.type !== "gap" || record.reason !== "window_exceeded")
        : leading),
      ...(checkpointGap ? [runtimeLogGap("window_exceeded", observedStream, earliest)] : []),
      ...(frontierDropped
        ? [runtimeLogGap("window_exceeded", observedStream, dedupResume!.lastTime)]
        : []),
      ...sanitized.records,
      ...(skipStalled
        ? [runtimeLogGap("window_exceeded", observedStream, stalledAt, true)]
        : truncated
          ? [
              runtimeLogGap(
                "truncated",
                observedStream,
                delivered.at(-1)?.time ?? null,
                stalledAt !== undefined,
              ),
            ]
          : []),
    ];
    // An ambiguous restore replays from the first row. When an ordered
    // prefix includes the start of its final timestamp group, rebuild its
    // count from that replay instead of counting earlier deliveries twice.
    const recount =
      ambiguousRestore &&
      ordered &&
      last !== undefined &&
      compareRuntimeLogTime(prefix[0]!.time!, last.time!) < 0;
    const kept = progressResume !== undefined && !replacedDuringRead && !skipStalled && !recount;
    let lastTime = kept ? progressResume.lastTime : null;
    let lastHashes = kept ? [...progressResume.lastHashes] : [];
    let frontierComplete = kept ? progressResume.frontierComplete === true : false;
    // Only time-based hash recovery loses positional proof. A signed suffix
    // match, like a prefix match, must preserve an explicitly unknown count.
    const hashMatchedAtFrontier =
      kept &&
      !checkpointValid &&
      !rolled &&
      !positional &&
      delivered.some(
        (line) =>
          line.time !== null && compareRuntimeLogTime(line.time, progressResume.lastTime!) === 0,
      );
    let frontierCount = !kept ? 0 : hashMatchedAtFrontier ? undefined : progressCount;
    if (last !== undefined) {
      if (lastTime === null || compareRuntimeLogTime(last.time!, lastTime) !== 0) {
        lastHashes = [];
        frontierCount = 0;
        // The first fetched timestamp can have been clipped by the requested tail.
        // A later frontier starts inside the fetched range; otherwise only a short,
        // uncut Driver page proves that no earlier copies were outside the tail.
        frontierComplete =
          ordered &&
          ((earliest !== null && compareRuntimeLogTime(earliest, last.time!) < 0) ||
            (chunk.lines.length < query.tailLines && !chunk.truncated));
      }
      lastTime = last.time;
      for (const line of delivered) {
        if (line.time !== null && compareRuntimeLogTime(line.time, lastTime!) === 0) {
          lastHashes.push(codec.lineHash(line.raw));
          if (frontierCount != null) {
            frontierCount += 1;
          }
        }
      }
    }
    // Recovery may return older rows from a fresh window. Preserve masking, but
    // never encode a PEM time boundary inconsistent with the delivered frontier.
    if (
      pemAfterTime !== null &&
      (lastTime === null || compareRuntimeLogTime(pemAfterTime, lastTime) !== 0)
    ) {
      pemAfterTime = null;
    }
    // Drained positions no longer need the pre-cut hashes. Retain the
    // verified time across quiet polls, appends and response pages.
    const finished = followPosition && !responsePending && lastTime !== null;
    const keepBase = !finished && dedupResume !== undefined;
    const count = positions.count(consumed);
    const anchor = positions.end(count);
    const baseEnd = positions.count(overlapEnd);
    // A quiet poll may see only part of the trailing run. Preserve its
    // original witnesses until delivery moves beyond them.
    let recovery: ContainerLogWindowCheckpoint["recovery"];
    if (recoveryFloor && windowSinceTime && retainCheckpoint) {
      const held = !hiddenTail && matchedEdge?.gap ? matchedEdge : edge;
      const { hashes, clipped } =
        held && end === 0 && anchor === boundary
          ? held
          : trailingProgress(codec, completeLines, anchor, consumed, windowSinceTime);
      // Refetch a timed cut behind the original response, not an obstruction
      // newly introduced while rereading that response.
      let unread = pageCut
        ? pendingOverlap(
            remaining,
            end,
            windowSinceTime,
            Date.parse(recoveryFloor),
            interruptedPage ? null : cutLine?.time,
          )
        : undefined;
      // A cut beyond the verified edge can expose only part of a pending page.
      // Advance through those rows without dropping the unread time bound.
      if (interruptedPage && pending) {
        const covered = pendingOverlap(selected, 0, windowSinceTime, pending.oldest);
        const left = pending.count - (covered?.count ?? 0);
        if (left > 0) {
          unread = {
            oldest: Math.min(pending.oldest, unread?.oldest ?? pending.oldest),
            count: Math.max(left, unread?.count ?? 0),
          };
        }
      }
      recovery = { floor: recoveryFloor, hashes, clipped, ...(unread ? { pending: unread } : {}) };
    }
    // A page cut or clock step in a moving read needs both the original
    // delivery bound and the narrower prefix bound until the next match.
    // Never reopen an interval already blocked by the Driver byte limit.
    const floor = sameStream ? originalFloor : windowSinceTime;
    const keepFloor =
      !replacedDuringRead &&
      lastTime !== null &&
      floor != null &&
      (!retainCheckpoint || (!afterCut && floor !== windowSinceTime));
    let suffix: string | undefined;
    let distinctRolls: number | undefined;
    let distinctShiftedRolls: number | undefined;
    if (
      retainCheckpoint &&
      finished &&
      nextStable.length >= 3 &&
      (recovery || completeLines.at(-1)?.time === lastTime)
    ) {
      if (
        checkpointValid &&
        checkpoint.seen === nextStable.length &&
        checkpoint.suffix &&
        (!recovery ||
          (checkpoint.distinctRolls !== undefined && checkpoint.distinctShiftedRolls !== undefined))
      ) {
        suffix = checkpoint.suffix;
        distinctRolls = checkpoint.distinctRolls;
        distinctShiftedRolls = checkpoint.distinctShiftedRolls;
      } else {
        const overlap = overlapDigests(codec, nextStable, nextStable.length, "prior");
        suffix = overlap.digests.join("");
        distinctRolls = overlap.distinctRolls;
        distinctShiftedRolls = overlap.distinctShiftedRolls;
      }
    }
    // Only a fully visible suffix can replace the original witness. A
    // shorter physical cut preserves it until the rest of the page returns.
    let responseWitness: ContainerLogWindowCheckpoint["responseWitness"];
    if (recovery && windowSinceTime && responseRemaining) {
      responseWitness = witness;
      if (responseRemaining === remaining.length - end) {
        const lines = remaining.slice(end).map(({ line }) => line);
        const floor = Date.parse(windowSinceTime);
        let oldest = floor;
        for (const { time } of lines) {
          if (validRuntimeLogFrontierTime(time)) {
            oldest = Math.min(oldest, Date.parse(time));
          }
        }
        responseWitness = {
          count: responseRemaining,
          depthMs: floor - oldest,
          hash: containerPrefixHash(codec, lines, responseRemaining),
        };
      }
    }
    const position: RuntimeLogCursorPosition = {
      viewId,
      container: pod.container,
      pod: pod.name,
      podUid: observedStream.podUid!,
      restartCount: observedStream.restartCount!,
      previous: query.previous,
      lastTime,
      lastHashes: lastHashes.slice(-RUNTIME_LOG_MAX_FRONTIER_HASHES),
      ...(keepFloor ? { sinceTime: floor } : {}),
      ...(keepFloor && afterCut ? { afterCut: true } : {}),
      frontierComplete,
      ...(frontierCount === undefined ? {} : { frontierCount }),
      ...(sanitized.pemOpen === undefined ? {} : { pemOpen: sanitized.pemOpen, pemAfterTime }),
      ...(retainCheckpoint
        ? {
            containerWindow: {
              sinceTime: windowSinceTime,
              ...(finished && oldestTime && (keepFloor || floor == null) ? { oldestTime } : {}),
              ...(recovery ? { recovery } : {}),
              ...(floor == null && windowSinceTime !== null ? { unbounded: true } : {}),
              tailLines: query.tailLines,
              count,
              seen: nextStable.length,
              hash: windowHash,
              truncated: chunk.truncated,
              ...(recovery && responsePending ? { responsePending: true } : {}),
              ...(responseWitness ? { responseWitness } : {}),
              ...(recovery && (pageCut || interruptedPage) && responseRemaining !== undefined
                ? { responseRemaining }
                : {}),
              baseTime: keepBase
                ? dedupResume.lastTime
                : (finished || keepOverlap) && !afterCut && (keepFloor || floor == null)
                  ? beforeOverlap
                  : null,
              baseHashes: !keepBase
                ? []
                : (dedupResume?.lastHashes.slice(-RUNTIME_LOG_MAX_FRONTIER_HASHES) ?? []),
              baseComplete: keepBase && dedupResume?.frontierComplete === true,
              basePositional: keepBase && positional,
              ...(suffix === undefined ? {} : { suffix }),
              ...(recovery && distinctRolls !== undefined ? { distinctRolls } : {}),
              ...(recovery && distinctShiftedRolls !== undefined ? { distinctShiftedRolls } : {}),
              ...(keepBase && baseEnd > 0 && baseEnd < nextStable.length
                ? { overlapEnd: baseEnd }
                : {}),
              ...(!keepBase || dedupResumeCount == null ? {} : { baseCount: dedupResumeCount }),
            },
          }
        : {}),
      issuedAt: readStartedAt,
    };
    return Object.freeze({
      revisionId: description.revisionId,
      source: query.source,
      stream: Object.freeze(observedStream),
      observedAt,
      records: Object.freeze(records),
      withheld: sanitized.withheld,
      truncated,
      cursor: codec.encode(binding, position),
    });
  });
}
