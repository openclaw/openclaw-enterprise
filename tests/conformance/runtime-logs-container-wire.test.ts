import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

import type { RuntimeLogStream } from "../../packages/contracts/src/index.ts";
import {
  readRuntimeLogPage,
  type RuntimeLogPage,
} from "../../packages/occ/src/runtime-logs/read.ts";
import {
  runtimeLogEvidence,
  sanitizeRuntimeLogChunk,
} from "../../packages/occ/src/runtime-logs/sanitize.ts";
import {
  assertTailMasked,
  cursorPayload,
  gatewayJson,
  logsRoute,
  messages,
  pemBegin,
  pemEnd,
  pollReader,
  syntheticPemTail,
} from "../helpers/runtime-logs-content.ts";
import { registerContainerCheckpointRecoveryCases } from "./runtime-logs-container-checkpoint-recovery-cases.ts";
import {
  cutPage,
  gapCount,
  iso,
  lineRecords,
  range,
  readPage,
  rowIds,
  type LogLine,
  type LogRoute,
  type WireResponse,
} from "./runtime-logs-container-wire-fixture.ts";

// Raw bytes plus 32 bytes of timestamp per line: what the kubelet's 1 MiB read covers.
const rawBytes = (lines: readonly LogLine[]) =>
  lines.reduce((bytes, line) => bytes + Buffer.byteLength(line.raw) + 32, 0);
type WalkProgress = Readonly<{
  lines: Readonly<ReturnType<typeof lineRecords>>;
  cursor: string | null | undefined;
  pages: number;
}>;
type WalkOptions = {
  tailLines: number;
  cursor?: string | null;
  message?: string;
  onPage?: (response: WireResponse, page: number, progress: WalkProgress) => void | Promise<void>;
  complete: (response: WireResponse, progress: WalkProgress) => boolean;
  completion: string;
};

// Stop only when the caller's completion condition is met; the cap is a safety bound.
async function walkPages(route: LogRoute, options: WalkOptions) {
  const lines: ReturnType<typeof lineRecords> = [];
  const progress = { lines, cursor: options.cursor, pages: 0 };
  while (progress.pages < 10) {
    const response = await readPage(
      route,
      { tailLines: options.tailLines, cursor: progress.cursor },
      options.message,
    );
    const page = progress.pages;
    progress.lines.push(...lineRecords(response.data));
    progress.cursor = response.data.cursor;
    progress.pages += 1;
    await options.onPage?.(response, page, progress);
    if (options.complete(response, progress)) {
      return {
        ...progress,
        response,
        get rows() {
          return rowIds({ records: progress.lines });
        },
      };
    }
  }
  const cursorState =
    progress.cursor === undefined || progress.cursor === null
      ? String(progress.cursor)
      : `present (${progress.cursor.length} chars)`;
  assert.fail(
    `page walk did not reach ${options.completion} after ${progress.pages} pages; cursor ${cursorState}`,
  );
}

// Ordinary drains must reach an untruncated page.
async function drain(route: LogRoute, options: Omit<WalkOptions, "complete" | "completion">) {
  return walkPages(route, {
    ...options,
    complete: (response) => !response.data.truncated,
    completion: "an untruncated page",
  });
}
// Every truncated page delivers at least one line.
function advances(response: WireResponse) {
  if (response.data.truncated) {
    assert.ok(lineRecords(response.data).length > 0, "a byte-cut page must advance");
  }
}

test("runtime container wire pages include escaped messages, cursor and HTTP metadata in the limit", async () => {
  const route = await logsRoute({ label: "wire-budget" });
  const started = Date.now() - 1000;
  route.state.lines = Array.from({ length: 70 }, (_, index) => ({
    time: iso(started + index),
    raw: gatewayJson(`row=${index}; 网络🙂 process arguments: ${'--option="value" '.repeat(500)}`),
  }));
  const { rows, cursor, pages } = await drain(route, {
    tailLines: 200,
    onPage(response, page) {
      assert.equal(response.body.meta.requestId.length, 40);
      assert.equal(
        Buffer.byteLength(response.text, "utf8"),
        Buffer.byteLength(JSON.stringify(response.body), "utf8"),
        "the actual formatter matches measured JSON, including Unicode",
      );
      if (page === 0) {
        const firstCount = lineRecords(response.data).length;
        assert.ok(firstCount > 0 && firstCount < 70);
        assert.equal(response.data.truncated, true);
      }
      advances(response);
    },
  });
  assert.ok(pages > 0, "expected a first page");
  assert.deepEqual(rows, range(70));
  const replay = await readPage(route, { cursor });
  assert.deepEqual(replay.data.records, []);
  assert.equal(
    route.calls.filter((call) => call.operation === "read").length,
    pages + 1,
    "prefix builds do not read the Driver again",
  );
  assert.equal(
    route.fixture.auditSink.events.filter(
      ({ action }) => action === "openclaw.agents.runtime_logs.view",
    ).length,
    1,
    "prefix builds and continuation do not open extra views",
  );
  const download = await route.read({ download: true });
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-type") ?? "", /^text\/plain\b/);
  assert.ok(Buffer.byteLength(download.text, "utf8") <= 512 * 1024);
  assert.ok(/row=\d+;/.test(download.text), "expected a fixture row in the download");
});

test("container log polls follow a clock step back without replaying the overlap", async () => {
  const route = await logsRoute({ label: "container-clock-step" });
  const time = (ns: number) => `2026-09-30T12:00:00.90000000${ns}Z`;
  const rows = [3, 1].map((ns, index) => ({ time: time(ns), raw: `row=${index}; ready` }));
  route.state.lines = rows;
  const first = await readPage(route, {});
  assert.deepEqual(rowIds(first.data), [0, 1]);
  const unchanged = await readPage(route, { cursor: first.data.cursor });
  assert.deepEqual(unchanged.data.records, []);

  // The clock is still catching up. The new row falls between two delivered timestamps.
  rows.push({ time: time(2), raw: "row=2; started" });
  const growing = await readPage(route, { cursor: unchanged.data.cursor });
  assert.deepEqual(rowIds(growing.data), [2]);
  rows.push({ time: time(4), raw: "row=3; connected" });
  const caughtUp = await readPage(route, { cursor: growing.data.cursor });
  assert.deepEqual(rowIds(caughtUp.data), [3]);
  const replay = await readPage(route, { cursor: caughtUp.data.cursor });
  assert.deepEqual(replay.data.records, []);
  const resized = await readPage(route, { tailLines: 5, cursor: replay.data.cursor });
  assert.deepEqual(rowIds(resized.data), []);

  // On a rolling tail the high timestamp drops out before the clock catches up.
  route.state.lines = rows.slice(0, 2);
  const full = await readPage(route, { tailLines: 2 });
  assert.deepEqual(rowIds(full.data), [0, 1]);
  assert.equal(gapCount(full.data, "window_exceeded"), 0);
  const stable = await readPage(route, { tailLines: 2, cursor: full.data.cursor });
  assert.deepEqual(stable.data.records, []);
  route.state.lines = rows.slice(1, 3);
  const rolled = await readPage(route, { tailLines: 2, cursor: full.data.cursor });
  assert.deepEqual(rowIds(rolled.data), [2]);

  route.state.lines = [rows[1]!, { time: time(1), raw: "row=2; started" }];
  const sameTime = await readPage(route, { tailLines: 2, cursor: full.data.cursor });
  assert.deepEqual(rowIds(sameTime.data), [2]);
});

test("container clock rollover keeps an already delivered high timestamp out of the next poll", async () => {
  const route = await logsRoute({ label: "container-rolling-overlap" });
  const start = Date.now() - 1000;
  const rows = [3, 1, 2, 4].map((ms, i) => ({ time: iso(start + ms), raw: `row=${i}; logged` }));
  route.state.lines = [rows[0]!, rows[3]!, rows[1]!];
  const three = await readPage(route, { tailLines: 3 });
  route.state.lines = [rows[3]!, rows[1]!, rows[2]!];
  const shifted = await readPage(route, { tailLines: 3, cursor: three.data.cursor });
  assert.deepEqual(rowIds(shifted.data), [2]);
  const next = await readPage(route, { tailLines: 3, cursor: shifted.data.cursor });
  assert.deepEqual(rowIds(next.data), []);
  route.state.lines = [rows[0]!, rows[1]!, rows[2]!];
  const short = await readPage(route, { tailLines: 5 });
  route.state.lines = [rows[1]!, rows[2]!, rows[3]!];
  const ordered = await readPage(route, { tailLines: 5, cursor: short.data.cursor });
  assert.deepEqual(rowIds(ordered.data), [3]);
  assert.equal(gapCount(ordered.data, "window_exceeded"), 0);
  route.state.lines = [rows[0]!, rows[3]!, rows[1]!, rows[2]!];
  const long = await readPage(route, { tailLines: 4 });
  route.state.lines = [...route.state.lines.slice(1), { time: iso(start + 5), raw: "row=4; next" }];
  const overlap = await readPage(route, { tailLines: 4, cursor: long.data.cursor });
  assert.deepEqual(rowIds(overlap.data), [4]);
  const uncut = await readPage(route, { tailLines: 5, cursor: long.data.cursor });
  assert.equal(gapCount(uncut.data, "window_exceeded"), 0);
  assert.ok(gapCount(overlap.data, "window_exceeded") > 0);
});

test("container clock rollover distinguishes ambiguous and unique short-tail matches", async (t) => {
  const start = Date.parse("2026-09-30T12:09:50Z");
  const row = (raw: string, second: number) => ({ time: iso(start + second * 1000), raw });
  const high = row("H", 10);
  const a = row("A", 5);
  const b = row("B", 5);
  const c = row("C", 6);
  const tail = [b, b, b, b, c];
  const check = async (before: LogLine[], after: LogLine[], expected: string[], gaps: number) => {
    const reader = pollReader();
    await reader.poll(before);
    const page = await reader.poll(after);
    assert.deepEqual(messages(page), expected);
    assert.equal(gapCount(page, "window_exceeded"), gaps);
    assert.deepEqual((await reader.poll(after)).records, []);
  };

  await t.test("one or two rows may overlap", () =>
    check([high, a, b, b], tail, ["B", "B", "C"], 1),
  );
  await t.test("two or three rows may overlap", () => check([high, b, b, b], tail, ["B", "C"], 1));
  await t.test("two distinct rows uniquely match", () => check([high, a, b], [a, b, c], ["C"], 0));
  await t.test("one row alone cannot establish a positional skip", () =>
    check([high, a, b], [b, b, c], ["C"], 1),
  );
  await t.test("a nonadjacent repeat permits a shorter overlap", () =>
    check([high, a, b, a], [a, b, a, c], ["C"], 1),
  );
  await t.test("a one-row alternative can lie beyond eight stored shifts", () => {
    const overlap = [b, ...range(8).map((i) => row(`item ${i}`, 5)), b];
    return check([high, ...overlap], [...overlap, c], ["C"], 1);
  });
  await t.test("a repeated pair can also lie beyond eight stored shifts", () => {
    const overlap = [a, b, ...range(8).map((i) => row(`item ${i}`, 5)), a, b];
    return check([high, ...overlap], [...overlap, c], ["C"], 1);
  });
});

test("container clock rollover does not hide a new row before a repeated pair", async () => {
  const route = await logsRoute({ label: "container-repeated-overlap" });
  const start = Date.now() - 1000;
  const row = (id: number, ms = 1) => ({ time: iso(start + ms), raw: `row=${id}; event` });
  route.state.lines = [row(0, 3), row(1), row(2), row(3)];
  const initial = await readPage(route, { tailLines: 4 });
  route.state.lines = [row(4), row(2), row(3), row(5, 2)];
  const rotated = await readPage(route, { tailLines: 4, cursor: initial.data.cursor });
  assert.deepEqual(rowIds(rotated.data), [4, 5]);
  const pair = [row(1), row(2, 2)];
  route.state.lines = [row(0, 3), ...pair, row(3), row(4), row(5), row(6), row(7), ...pair];
  const full = await readPage(route, { tailLines: 10 });
  route.state.lines = [...route.state.lines.slice(1), row(8, 3)];
  const long = await readPage(route, { tailLines: 10, cursor: full.data.cursor });
  assert.deepEqual(rowIds(long.data), [8]);
  route.state.lines = [row(0, 3), row(1), row(2, 3)];
  const prior = await readPage(route, { tailLines: 3 });
  route.state.lines = [row(1), row(2, 3), row(0, 3)];
  const caughtUp = await readPage(route, { tailLines: 3, cursor: prior.data.cursor });
  assert.deepEqual(rowIds(caughtUp.data), [0]);
});

test("container follow ignores changes to prepended history before a verified overlap", async () => {
  const reader = pollReader();
  const now = Date.parse("2026-09-30T12:10:00Z");
  const rows = [-5500, -4500, -1000, -2000, -4500].map((ms, i) => ({
    time: iso(now + ms),
    raw: `row=${i}; event`,
  }));
  await reader.poll(rows.slice(0, 3));
  assert.deepEqual(rowIds(await reader.poll(rows.slice(2, 4))), [3]);
  assert.deepEqual(rowIds(await reader.poll(rows.slice(1))), [4]);
  // Rounding the same checkpoint read outward now brings back one more old row.
  assert.deepEqual((await reader.poll(rows, { elapsed: 200 })).records, []);
  assert.deepEqual((await reader.poll(rows.slice(1), { elapsed: 1000 })).records, []);
});

test("container full tails handle a first backward step at the delivered frontier", async () => {
  const now = Date.parse("2026-09-30T12:10:00Z");
  const a = { time: iso(now - 2000), raw: "A" };
  const b = { time: iso(now - 1000), raw: "B" };
  const c = { time: iso(now - 1500), raw: "C" };
  const options = { query: { tailLines: 2 } };
  const reader = pollReader();
  assert.deepEqual(await reader.shown([a, b], options), ["A", "B"]);
  assert.deepEqual(await reader.shown([b, c], options), ["C"]);
  assert.deepEqual((await reader.poll([b, c], options)).records, []);

  // A clipped group of identical rows cannot establish which B survived.
  const ambiguous = pollReader();
  await ambiguous.poll([b, b], options);
  const changed = await ambiguous.poll([b, c], options);
  assert.equal(gapCount(changed, "window_exceeded"), 1);
  assert.deepEqual((await ambiguous.poll([b, c], options)).records, []);
});

test("container clock rollover advances on a full tail beyond the stored hash count", async () => {
  const route = await logsRoute({ label: "container-rolling-large" });
  const start = Date.now() - 1000;
  const row = (id: number, ms: number) => ({ time: iso(start + ms), raw: `row=${id}; event` });
  for (const tailLines of [9, 200]) {
    route.state.lines = range(tailLines).map((i) => row(i, i + 10));
    const initial = await readPage(route, { tailLines });
    route.state.lines = [...route.state.lines.slice(1), row(tailLines, 1)];
    const stepped = await readPage(route, { tailLines, cursor: initial.data.cursor });
    assert.deepEqual(rowIds(stepped.data), [tailLines]);
    route.state.lines = [
      ...route.state.lines.slice(2),
      row(tailLines + 1, 2),
      row(tailLines + 2, 3),
    ];
    const next = await readPage(route, { tailLines, cursor: stepped.data.cursor });
    assert.deepEqual(rowIds(next.data), [tailLines + 1, tailLines + 2]);
  }
});

test("container checkpoint recovery accounts for prior Driver cuts and full tails", async (t) => {
  const start = Date.parse("2026-09-30T12:09:48Z");
  const row = (raw: string, second: number) => ({ time: iso(start + second * 1000), raw });
  const high = row("H", 12);
  const a = row("A", 8);
  const b = row("B", 9);
  const partial = row("P", 5);
  const next = [a, b, row("C", 13)];
  const check = async (before: LogLine[], tailLines: number, gaps: number, truncated = false) => {
    const reader = pollReader();
    const first = await reader.poll(before, {
      query: { tailLines: Math.max(before.length, tailLines) },
      truncated,
    });
    const query = { tailLines };
    const page = await reader.poll(next, { query, elapsed: 1000 });
    if (truncated) {
      // At second 13 the overlap starts at 7. P was never delivered and is now outside it.
      assert.equal(gapCount(first, "truncated"), 1);
      assert.ok(!messages(first).includes("P"));
      assert.equal(reader.requests.at(-1)?.sinceSeconds, 6);
    }
    assert.deepEqual(messages(page), ["C"]);
    assert.equal(gapCount(page, "window_exceeded"), gaps);
    assert.deepEqual((await reader.poll(next, { query, elapsed: 2000 })).records, []);
  };

  await t.test("an exact prefix does not account for P", async () => {
    const reader = pollReader();
    const query = { tailLines: 4 };
    const prefix = [high, row("L", 11)];
    const first = await reader.poll([...prefix, partial], { query, truncated: true });
    assert.deepEqual(messages(first), ["H", "L"]);
    assert.equal(gapCount(first, "truncated"), 1);

    // At second 13 the four-second reread includes both complete rows but excludes P.
    const after = [...prefix, row("C", 13)];
    const page = await reader.poll(after, { query, elapsed: 1000 });
    assert.equal(reader.requests.at(-1)?.sinceSeconds, 4);
    assert.deepEqual(messages(page), ["C"]);
    assert.equal(gapCount(page, "window_exceeded"), 1);
    assert.deepEqual((await reader.poll(after, { query, elapsed: 2000 })).records, []);
  });
  await t.test("a unique suffix does not account for P", () =>
    check([high, a, b, partial], 4, 1, true),
  );
  // The narrowed read also excludes X, so only the timestamp frontier matches.
  await t.test("a covered frontier does not account for P", () =>
    check([high, a, row("X", 6), b, partial], 5, 1, true),
  );
  await t.test("a short uncut suffix accounts for the overlap", () => check([high, a, b], 4, 0));
  await t.test("a full suffix reports one gap", () => check([high, a, b], 3, 1));
  // Dropping nine rows exceeds the signed shifts. The frontier is still present.
  const long = [...range(9).map((i) => row(`H${i}`, 12)), a, b];
  await t.test("a short uncut frontier needs no gap", () => check(long, 4, 0));
  await t.test("a full frontier reports one gap", () => check(long, 3, 1));
});

async function boundedByteCut() {
  const reader = pollReader();
  const now = Date.parse("2026-09-30T12:10:00Z");
  const row = (raw: string, age: number) => ({ raw, time: iso(now - age * 1000) });
  const prefix = [row("H", 1), row("B", 2)];
  const first = await reader.poll([...prefix, row("partial", 8)], {
    query: { sinceSeconds: 60 },
    truncated: true,
  });
  assert.deepEqual(messages(first), ["H", "B"]);
  return { reader, row, prefix };
}

test("a bounded Follow preserves the delivery interval when a byte cut clears", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const rows = [...prefix, row("C", 3)];
  const recovered = await reader.poll(rows);
  assert.equal(reader.requests.at(-1)?.sinceSeconds, 4);
  assert.deepEqual(messages(recovered), ["C"]);
  assert.equal(gapCount(recovered, "window_exceeded"), 1);

  // D is older than the recovery read but still inside the original minute.
  rows.push(row("D", 5));
  const appended = await reader.poll(rows);
  assert.equal(reader.requests.at(-1)?.sinceSeconds, 6);
  assert.deepEqual(messages(appended), ["D"]);
  assert.equal(gapCount(appended, "window_exceeded"), 0);
  assert.deepEqual((await reader.poll(rows)).records, []);
});

test("a wider post-cut read restores history inside the prefix without replay", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const c = row("C", 3);
  assert.deepEqual(messages(await reader.poll([...prefix, c])), ["C"]);
  const restored = [...prefix, row("history", 5), c];
  assert.deepEqual((await reader.poll(restored)).records, []);
  restored.push(row("D", 5));
  assert.deepEqual(messages(await reader.poll(restored)), ["D"]);
  assert.deepEqual((await reader.poll(restored)).records, []);
});

test("post-cut Follow tolerates history appearing and disappearing with rounding", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const c = row("C", 3);
  const d = row("D", 3.5);
  const e = row("E", 5);
  const x = row("history", 6.5);
  assert.deepEqual(await reader.shown([...prefix, c]), ["C"]);
  assert.deepEqual(await reader.shown([...prefix, x, c, d, e], { elapsed: 250 }), ["D", "E"]);
  assert.deepEqual((await reader.poll([...prefix, c, d, e], { elapsed: 900 })).records, []);
  assert.deepEqual((await reader.poll([...prefix, x, c, d, e], { elapsed: 1250 })).records, []);
});

test("post-cut Follow checks restored history between subsequent appends", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const rows = [...prefix, row("C", 3)];
  assert.deepEqual(await reader.shown(rows), ["C"]);
  const d = row("D", 3.5);
  assert.deepEqual(await reader.shown([...rows, d], { elapsed: 900 }), ["D"]);
  const restored = [...rows, row("X", 6.5), d];
  assert.deepEqual((await reader.poll(restored, { elapsed: 1250 })).records, []);
  assert.deepEqual(await reader.shown([...restored, row("E", 5)], { elapsed: 1260 }), ["E"]);
});

test("post-cut Follow checks the remaining signed suffix after a roll", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const c = row("C", 3);
  assert.deepEqual(await reader.shown([...prefix, c]), ["C"]);
  const rolled = [prefix[1]!, row("X", 5), c, row("D", 3.5)];
  assert.deepEqual(await reader.shown(rolled, { query: { tailLines: 5 } }), ["D"]);
  assert.deepEqual((await reader.poll(rolled, { query: { tailLines: 5 } })).records, []);
});

test("a shorter stable cut can still advance past a verified rolled suffix", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const suffix = [row("X", 2.5), row("Y", 2.8)];
  await reader.poll([...prefix, row("C", 3), ...suffix]);
  // The missing prefix rolled away. The signed suffix still anchors the new row.
  const next = await reader.poll([...suffix, row("Z", 1.5), row("partial", 0.5)], {
    elapsed: 900,
    truncated: true,
  });
  assert.deepEqual(messages(next), ["Z"]);
  assert.equal(gapCount(next, "window_exceeded"), 1);
});

test("a rounded-out append cannot hide a later clock step or a rolled suffix", async () => {
  for (const shift of [0, 1]) {
    const { reader, row, prefix } = await boundedByteCut();
    const rows = [...prefix, row("C", 3)];
    assert.deepEqual(await reader.shown(rows), ["C"]);
    const d = row("D", 6.5);
    const e = row("E", 0.5);
    const f = row("F", 3.5);
    assert.deepEqual(await reader.shown([...rows, d, e], { elapsed: 250 }), ["D", "E"]);
    const visible = rows.slice(shift);
    const next = await reader.poll([...visible, e, f], { elapsed: 900 });
    assert.deepEqual(messages(next), ["F"]);
    assert.equal(gapCount(next, "window_exceeded"), 0);
    const restored = await reader.poll([...visible, d, e, f], { elapsed: 1250 });
    assert.deepEqual(restored.records, []);
  }
});

test("post-cut Follow remembers a trailing append while rounding hides it", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const rows = [...prefix, row("C", 3)];
  const wider = [...rows, row("D", 6.5)];
  assert.deepEqual(await reader.shown(rows), ["C"]);
  assert.deepEqual(await reader.shown(wider, { elapsed: 250 }), ["D"]);
  assert.deepEqual((await reader.poll(rows, { elapsed: 900 })).records, []);
  assert.deepEqual((await reader.poll(wider, { elapsed: 1250 })).records, []);
});

test("post-cut Follow keeps a partially visible trailing run across polls", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const core = [...prefix, row("C", 3)];
  const d = row("D", 6.5);
  const e = row("E", 5);
  const f = row("F", 5.5);
  assert.deepEqual(await reader.shown(core), ["C"]);
  assert.deepEqual(await reader.shown([...core, d, e], { elapsed: 250 }), ["D", "E"]);
  // D disappears but E is still present when F is appended.
  assert.deepEqual(await reader.shown([...core, e, f], { elapsed: 900 }), ["F"]);
  assert.deepEqual((await reader.poll([...core, d, e, f], { elapsed: 1250 })).records, []);
});

test("post-cut Follow retains the common boundary across a long rounded tail", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const core = [...prefix, row("C", 3)];
  await reader.poll(core);
  const narrow = [...core, row("visible", 5)];
  const extra = range(12).map((i) => row(`old ${i}`, 6.3 + i / 100));
  const wide = [...narrow, ...extra];
  assert.deepEqual(await reader.shown(wide, { elapsed: 250 }), [
    "visible",
    ...extra.map(({ raw }) => raw),
  ]);
  assert.deepEqual((await reader.poll(narrow, { elapsed: 900 })).records, []);
  // More distinct times than the cursor retains leave an ambiguous middle.
  const partial = [...narrow, ...extra.slice(0, 3)];
  const uncertain = await reader.poll(partial, { elapsed: 1675 });
  assert.deepEqual(messages(uncertain), []);
  assert.equal(gapCount(uncertain, "window_exceeded"), 1);
  assert.deepEqual((await reader.poll(partial, { elapsed: 2675 })).records, []);
  assert.deepEqual((await reader.poll(wide, { elapsed: 3250 })).records, []);
});

test("post-cut Follow delivers a new row when a long trailing run rounds out", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const core = [...prefix, row("C", 3)];
  await reader.poll(core);
  const extra = range(12).map((i) => row(`old ${i}`, 6.3 + i / 100));
  await reader.poll([...core, ...extra], { elapsed: 250 });
  const d = row("D", 5);
  const next = await reader.poll([...core, d], { elapsed: 900 });
  assert.deepEqual(messages(next), ["D"]);
  assert.equal(gapCount(next, "window_exceeded"), 0);
  assert.deepEqual((await reader.poll([...core, ...extra, d], { elapsed: 1250 })).records, []);
});

async function recoveredByteCut(
  obstructionAge = 8000,
  identity = { name: "gateway-0", uid: "pod-0" },
  tailLines = 1000,
) {
  const { binding, codec } = pollReader();
  const pod = { ...identity, container: "gateway", restartCount: 0 };
  const start = Date.parse("2026-09-30T12:10:00Z");
  const row = (id: number, age: number, data = "") => ({
    time: iso(start - age),
    raw: `row=${id}; ${data}`,
  });
  // The initial 1 MiB obstruction stays in the file throughout Follow.
  const file = [row(200, 1000), row(201, 2000), row(202, obstructionAge, "x".repeat(1024 * 1024))];
  const requests: number[] = [];
  const partialTimestamps: number[] = [];
  let cursor: string | undefined;
  async function poll(elapsed: number, filterDelay = 0) {
    const reads = requests.length;
    const now = start + elapsed;
    const page = await readRuntimeLogPage({
      binding,
      codec,
      now: () => now,
      signal: new AbortController().signal,
      admitView: async () => undefined,
      description: {
        revisionId: binding.revisionId,
        observedAt: iso(now),
        pods: [],
        sources: [
          { id: "gateway", kind: "container", available: true, pods: [pod], retention: "current" },
        ],
      },
      query: {
        source: "gateway",
        previous: false,
        tailLines,
        ...(cursor === undefined ? { sinceSeconds: 60 } : { cursor }),
      },
      readLogs: async ({ sinceSeconds, tailLines, limitBytes, source, podUid, container }) => {
        assert.ok(sinceSeconds !== undefined);
        assert.equal(limitBytes, 1024 * 1024);
        requests.push(sinceSeconds);
        // Apply the reader's real tail, relative filter and byte budget to ASCII rows.
        const lines: LogLine[] = [];
        let left = limitBytes;
        for (const line of file.slice(-tailLines)) {
          if (Date.parse(line.time) < now + filterDelay - sinceSeconds * 1000) {
            continue;
          }
          if (left <= line.time.length) {
            // No separating space reached the Driver, so it cannot parse a time.
            partialTimestamps.push(left);
            lines.push({ time: null, raw: line.time.slice(0, left) });
            left = 0;
            break;
          }
          left -= line.time.length + 1;
          lines.push({ time: line.time, raw: line.raw.slice(0, left) });
          left -= line.raw.length + 1;
          if (left <= 0) {
            break;
          }
        }
        return {
          stream: { source, pod: pod.name, podUid, container, restartCount: 0 },
          observedAt: iso(now),
          lines,
          truncated: left <= 0,
        };
      },
    });
    assert.equal(requests.length, reads + 1);
    assert.ok(page.cursor && page.cursor.split(".")[1]!.length <= 1900);
    cursor = page.cursor;
    return page;
  }

  const initial = await poll(0);
  assert.deepEqual(rowIds(initial), [200, 201]);
  assert.equal(gapCount(initial, "truncated"), 1);
  file.push(row(203, 3000));
  const recovery = await poll(0);
  assert.deepEqual(rowIds(recovery), [203]);
  assert.equal(gapCount(recovery, "window_exceeded"), 1);
  return { file, row, poll, requests, partialTimestamps };
}

test("a second Driver cut promotes delivered trailing rows without replay", async () => {
  for (const ids of [[204], [204, 204]]) {
    const { file, row, poll, requests } = await recoveredByteCut();
    file.push(...ids.map((id) => row(id, 5000)), row(205, 5800, "x".repeat(1024 * 1024)));
    const cut = await poll(0);
    assert.deepEqual(rowIds(cut), ids);
    assert.equal(cut.truncated, true);
    // The next read includes the delivered occurrences in its stable prefix.
    for (const elapsed of [0, 0]) {
      const repeated = await poll(elapsed);
      assert.deepEqual(rowIds(repeated), []);
      assert.equal(gapCount(repeated, "truncated"), 1);
    }
    assert.deepEqual(requests, [60, 4, 6, 7, 7]);
    assert.equal(gapCount(await poll(3500), "window_exceeded"), 1);
    file.push(row(206, -4000));
    assert.deepEqual(rowIds(await poll(4200)), [206]);
    assert.deepEqual((await poll(4500)).records, []);
  }
});

test("post-cut Follow refetches older pending rows in file order", async () => {
  const { file, row, poll, requests } = await recoveredByteCut();
  // The oldest pending row is not the first. No writes follow this burst.
  const rows = range(140).map((i) => row(i, 3000 + i * 5, '"'.repeat(3000)));
  rows.splice(110, 0, row(150, 6050), row(151, 6500), row(152, 6500));
  file.push(...rows);
  const first = await poll(250);
  assert.ok(first.truncated && rowIds(first).length < 110);
  const next = await poll(900);
  assert.deepEqual(
    [...rowIds(first), ...rowIds(next)],
    [...range(110), 150, 151, 152, ...range(30).map((i) => i + 110)],
  );
  assert.equal(next.truncated, false);
  assert.equal(gapCount(next, "window_exceeded"), 0);
  for (const elapsed of [970, 1250, 1320]) {
    assert.deepEqual((await poll(elapsed)).records, []);
  }
  assert.deepEqual(requests, [60, 4, 7, 8, 7, 8, 8]);
});

async function interruptedPage(obstructionAge = 7000, paddingBytes = 0) {
  const reader = await recoveredByteCut(paddingBytes > 0 ? 8000 : obstructionAge);
  const { file, row, poll } = reader;
  const rows = range(140).map((i) => row(i, 3000 + i * 5, '"'.repeat(3000)));
  rows.splice(110, 0, row(150, 6500));
  if (paddingBytes > 0) {
    // Restored padding moves the byte cut into a stable row, not the padding itself.
    rows.splice(83, 0, row(204, obstructionAge, "x".repeat(paddingBytes)));
  }
  file.push(...rows);
  const first = await poll(250);
  assert.equal(first.truncated, true);
  assert.deepEqual(rowIds(first), range(83));
  return reader;
}

test("post-cut Follow retains the pending page through temporary Driver cuts", async () => {
  // At 1005 ms even the ordinary rounded overlap can reach the earlier cut.
  for (const [age, second, paddingBytes] of [
    [7000, 970, 0],
    [6990, 1005, 0],
    [7000, 970, 796_000], // Cut inside the first unread row (83).
    [7000, 970, 644_000], // The read passes row 150 but still lacks the full prefix.
    [6990, 1005, 750_000],
  ] as const) {
    const { file, row, poll, requests } = await interruptedPage(age, paddingBytes);
    for (const elapsed of [900, second]) {
      const blocked = await poll(elapsed);
      assert.deepEqual(rowIds(blocked), []);
      assert.equal(gapCount(blocked, "truncated"), 1);
      assert.equal(gapCount(blocked, "window_exceeded"), 0);
    }
    // Eight seconds now includes row 150 but excludes the obstruction.
    const resumed = await poll(1250);
    const expected = range(140);
    expected.splice(110, 0, 150);
    assert.deepEqual(rowIds(resumed), expected.slice(83));
    assert.equal(resumed.truncated, false);
    assert.equal(gapCount(resumed, "window_exceeded"), 0);
    assert.deepEqual(requests, [60, 4, 7, 8, 8, 8]);
    for (const elapsed of [1320, 1650]) {
      assert.deepEqual((await poll(elapsed)).records, []);
    }
    file.push(row(151, -1700));
    assert.deepEqual(rowIds(await poll(1780)), [151]);
    assert.deepEqual((await poll(1990)).records, []);
    // The same obstruction can return after the pending page has drained.
    assert.deepEqual(rowIds(await poll(2005)), []);
    assert.deepEqual((await poll(2320)).records, []);
  }
});

test("an empty final retry releases the shortened range after the log tail rolls", async () => {
  const { file, row, poll } = await recoveredByteCut(6500, undefined, 144);
  file.push(...range(140).map((i) => row(i, 5999 - i, '"'.repeat(3000))));
  assert.deepEqual(rowIds(await poll(900)), range(83));
  for (const elapsed of [1250, 2250, 3250, 4250, 4900, 5250]) {
    assert.deepEqual(rowIds(await poll(elapsed)), []);
  }
  // Evict the four setup lines, including the obstruction. At this cadence
  // the shortened filter misses the entire tail on every subsequent poll.
  file.push(...range(4).map((i) => row(151 + i, 5800)));
  assert.deepEqual(rowIds(await poll(6400)), []);
  const next = await poll(7400);
  assert.deepEqual(rowIds(next), [...range(140).slice(83), 151, 152, 153, 154]);
  assert.deepEqual(rowIds(await poll(8400)), []);
  file.push(row(155, -8500));
  assert.deepEqual(rowIds(await poll(9400)), [155]);
});

test("post-cut Follow resumes with a gap if every pending reread is blocked", async () => {
  const { file, row, poll } = await interruptedPage();
  const delivered: number[] = [];
  let gaps = 0;
  // At this phase no whole-second request can reach row 150 without the obstruction.
  for (const elapsed of [900, 1900, 2900, 3900, 4900]) {
    const page = await poll(elapsed);
    delivered.push(...rowIds(page));
    gaps += gapCount(page, "window_exceeded");
  }
  assert.deepEqual(delivered, range(140).slice(83));
  assert.equal(gaps, 1);
  assert.deepEqual((await poll(5900)).records, []);
  file.push(row(151, -6100));
  assert.deepEqual(rowIds(await poll(6900)), [151]);
  assert.deepEqual((await poll(7900)).records, []);
});

test("a new Driver cut preserves a recovery page without an older pending row", async () => {
  for (const anchorAge of [500, 3000, 3500, 4000, null]) {
    const { file, row, poll } = await recoveredByteCut();
    file.push(...range(140).map((i) => row(i, 5000 + i * 5, '"'.repeat(3000))));
    const expected = range(140);
    if (anchorAge !== null) {
      file.push(row(150, anchorAge));
      expected.push(150);
    }
    // The response fills before the stable anchor. With no anchor, only the
    // trailing hashes distinguish the delivered prefix from the rest of the page.
    const first = await poll(250);
    assert.equal(first.truncated, true);
    assert.deepEqual(rowIds(first), range(83));
    file.push(row(204, 5000, "x".repeat(1024 * 1024)));
    const next = await poll(900);
    assert.equal(next.truncated, true);
    assert.deepEqual(rowIds(next), expected.slice(83));
    for (const elapsed of [970, 1250, 1320, 1650, 1990, 3500]) {
      assert.deepEqual(rowIds(await poll(elapsed)), []);
    }
    file.push(row(151, -4100));
    const later = [...rowIds(await poll(4200)), ...rowIds(await poll(4500))];
    assert.deepEqual(later, [151]);
    assert.deepEqual(rowIds(await poll(4700)), []);
  }
});

test("a recovery page can end at its last stable row with trailing rows still unread", async () => {
  // These stream identifiers add 15 bytes per record, putting the anchor at the page break.
  const { file, row, poll } = await recoveredByteCut(8000, {
    name: "gateway-test-0",
    uid: "synthetic-pod-0",
  });
  const rows = range(180).map((i) => row(i, 5000 + i * 5, '"'.repeat(3000)));
  rows.splice(165, 0, row(180, 500));
  file.push(...rows);
  assert.deepEqual(rowIds(await poll(250)), range(83));
  file.push(row(204, 5000, "x".repeat(1024 * 1024)));
  // Only the response budget, not the Driver cut, separates row 180 from row 165.
  assert.deepEqual(rowIds(await poll(900)), [...range(165).slice(83), 180]);
  assert.deepEqual(rowIds(await poll(970)), range(180).slice(165));
  assert.deepEqual(rowIds(await poll(1250)), []);
});

test("Driver delay cannot replay a drained clipped tail on the ordinary overlap", async () => {
  const { file, row, poll, requests } = await recoveredByteCut();
  file.push(...range(140).map((i) => row(i, 5860 + i, '"'.repeat(3000))));
  assert.deepEqual(rowIds(await poll(250)), range(83));
  assert.deepEqual(rowIds(await poll(350)), range(140).slice(83));
  // Only the Driver filter runs 80 ms later. IDs 0–70 remain, but the
  // signed trailing endpoint is outside the actual seven-second read.
  assert.deepEqual(rowIds(await poll(990, 80)), []);
  for (const elapsed of [1110, 1230]) {
    assert.deepEqual((await poll(elapsed)).records, []);
  }
  assert.deepEqual(requests, [60, 4, 7, 7, 7, 8, 8]);
  file.push(row(151, -1350));
  assert.deepEqual(rowIds(await poll(1400)), [151]);
  assert.deepEqual((await poll(1460)).records, []);
});

test("a delayed filter cannot skip fresh trailing rows before a new stable row", async () => {
  const { file, row, poll } = await recoveredByteCut();
  file.push(...range(12).map((i) => row(i, 5929 + i)));
  assert.deepEqual(rowIds(await poll(250)), range(12));
  // The short read mixes two old rows with a new one before the next anchor.
  file.push(row(151, 5000), row(152, -880));
  const short = await poll(990, 80);
  const restored = await poll(1110);
  assert.deepEqual([...rowIds(short), ...rowIds(restored)], [151, 152]);
  assert.deepEqual((await poll(1230)).records, []);
});

test("a narrowed retry preserves a clipped trailing position through widening", async () => {
  const { file, row, poll, requests } = await recoveredByteCut(6500);
  file.push(...range(140).map((i) => row(i, 5000 + i * 5, '"'.repeat(3000))));
  assert.deepEqual(rowIds(await poll(900)), range(83));
  assert.deepEqual(rowIds(await poll(970)), range(140).slice(83));
  // Four blocked reads shorten the overlap. Only IDs 0–20 fit the new
  // time bound, not the delivered endpoint at 139.
  for (const elapsed of [1250, 2250, 3250, 4250, 4900, 4950]) {
    assert.deepEqual(rowIds(await poll(elapsed)), []);
  }
  assert.deepEqual(requests, [60, 4, 7, 7, 8, 9, 10, 11, 10, 11]);
  for (const elapsed of [5250, 6250, 7250, 8250, 8900, 8950]) {
    assert.deepEqual(rowIds(await poll(elapsed)), []);
  }
  file.push(row(151, -9000));
  assert.deepEqual(rowIds(await poll(9950)), [151]);
  assert.deepEqual((await poll(9970)).records, []);
});

test("a new stable row cannot advance past a hidden unfinished page", async () => {
  const { file, row, poll } = await recoveredByteCut(6500);
  file.push(...range(140).map((i) => row(i, 5000 + i * 5, '"'.repeat(3000))));
  assert.deepEqual(rowIds(await poll(900)), range(83));
  for (const elapsed of [1250, 2250, 3250, 4250]) {
    assert.deepEqual(rowIds(await poll(elapsed)), []);
  }
  // Both appends fit the shorter read, but IDs 83–139 must still precede them.
  file.push(row(150, 4500), row(151, -4890));
  assert.deepEqual(rowIds(await poll(4900)), []);
  assert.deepEqual(rowIds(await poll(4950)), [...range(140).slice(83), 150, 151]);
  assert.deepEqual((await poll(4970)).records, []);
});

test("a matching endpoint cannot advance a narrower read past unread rows", async () => {
  for (const [fresh, cut] of [
    [[151], false],
    [[151, 152, 153], false],
    [[151], true],
  ] as const) {
    const { file, row, poll, requests } = await recoveredByteCut(6500);
    // The shorter read sees every delivered row, but none of the 57 still owed.
    file.push(...range(140).map((i) => row(i, i < 83 ? 5000 : 5500, '"'.repeat(3000))));
    assert.deepEqual(rowIds(await poll(900)), range(83));
    for (const elapsed of [1250, 2250, 3250, 4250]) {
      assert.deepEqual(rowIds(await poll(elapsed)), []);
    }
    file.push(...fresh.map((id) => row(id, -4890)));
    if (cut) {
      // A newer cut after the append cannot prove the earlier page was drained.
      file.push(row(204, -4890, "b".repeat(1024 * 1024)));
    }
    const narrow = await poll(4900);
    assert.equal(narrow.truncated, cut);
    assert.deepEqual(rowIds(narrow), []);
    assert.deepEqual(rowIds(await poll(4950)), [...range(140).slice(83), ...fresh]);
    assert.deepEqual(requests, [60, 4, 7, 8, 9, 10, 11, 10, 11]);
    const quiet = await poll(4970);
    assert.deepEqual(rowIds(quiet), []);
    if (!cut) {
      assert.deepEqual(quiet.records, []);
    }
  }
});

test("an ordinary delayed read cannot skip unread rows before a stable anchor", async () => {
  // At 6001 ms the unread rows have a time hint, but it still requests seven seconds.
  for (const [age, freshCount] of [
    [5990, 0],
    [5990, 57],
    [6001, 0],
  ] as const) {
    const { file, row, poll, requests } = await recoveredByteCut();
    file.push(...range(140).map((i) => row(i, i < 83 ? 5000 : age, '"'.repeat(3000))));
    file.push(row(150, 3500));
    assert.deepEqual(rowIds(await poll(250)), range(83));
    // Only the Driver filter runs late. It still sees 150 but misses the
    // 57 preceding rows. New rows after 150 can restore the count, not the page.
    const fresh = range(freshCount).map((i) => 300 + i);
    file.push(...fresh.map((id) => row(id, -980)));
    assert.deepEqual((await poll(990, 80)).records, []);
    const restored = await poll(1110);
    assert.deepEqual(rowIds(restored), [...range(140).slice(83), 150, ...fresh]);
    assert.equal(gapCount(restored, "window_exceeded"), 0);
    assert.deepEqual((await poll(1230)).records, []);
    assert.deepEqual(requests, [60, 4, 7, 7, 8, 8]);
  }
});

test("a delayed read cannot replace unread rows with fresh trailing writes", async () => {
  for (const anchors of [[150], []]) {
    const { file, row, poll } = await recoveredByteCut();
    file.push(...range(140).map((i) => row(i, i < 83 ? 5000 : 5990, '"'.repeat(3000))));
    file.push(...anchors.map((id) => row(id, 3500)));
    assert.deepEqual(rowIds(await poll(250)), range(83));
    // The filter hides 83–139. Their replacements neither change the
    // visible count nor add a stable row to the signed prefix.
    const fresh = range(57).map((i) => 300 + i);
    file.push(...fresh.map((id) => row(id, 4500)));
    assert.deepEqual((await poll(990, 80)).records, []);
    const restored = await poll(1110);
    assert.deepEqual(rowIds(restored), [...range(140).slice(83), ...anchors, ...fresh]);
    assert.equal(gapCount(restored, "window_exceeded"), 0);
    assert.deepEqual((await poll(1230)).records, []);
  }
});

test("a new byte cut cannot certify a trailing write as an unread prefix", async () => {
  const { file, row, poll, requests } = await recoveredByteCut();
  file.push(...range(140).map((i) => row(i, i < 83 ? 5000 : 5990, '"'.repeat(3000))));
  assert.deepEqual(rowIds(await poll(250)), range(83));
  // The late filter hides 83–139. Neither the append nor the new cut
  // reaches the oldest unread time, so 151 cannot establish progress.
  file.push(row(151, 4500), row(240, 5000, "x".repeat(1024 * 1024)));
  const short = await poll(990, 80);
  assert.equal(short.truncated, true);
  assert.deepEqual(rowIds(short), []);
  assert.deepEqual(rowIds(await poll(1110)), [...range(140).slice(83), 151]);
  assert.deepEqual(rowIds(await poll(1230)), []);
  assert.deepEqual(requests, [60, 4, 7, 7, 8, 8]);
});

test("a partial delivery retains the unread span across the next short read", async () => {
  const { file, row, poll, requests } = await recoveredByteCut();
  const rows = range(140).map((i) => row(i, i < 90 ? 5000 : 6500, '"'.repeat(3000)));
  rows.splice(90, 0, row(240, 7000, "x".repeat(1024 * 1024)));
  file.push(...rows);
  assert.deepEqual(rowIds(await poll(250)), range(83));
  // The first cut permits seven rows, but hides all 50 timed pending rows.
  assert.deepEqual(rowIds(await poll(900)), range(90).slice(83));
  file.push(row(151, 4500), row(241, 5000, "b".repeat(1024 * 1024)));
  assert.deepEqual(rowIds(await poll(1490, 80)), []);
  assert.deepEqual(rowIds(await poll(2250)), [...range(140).slice(90), 151]);
  assert.deepEqual(rowIds(await poll(2450)), []);
  assert.deepEqual(requests, [60, 4, 7, 8, 8, 9, 9]);
});

test("a widened uncut read rechecks missing rows before advancing past the anchor", async () => {
  const { file, row, poll, requests } = await recoveredByteCut();
  file.push(...range(140).map((i) => row(i, i < 83 ? 5000 : 6980, '"'.repeat(3000))));
  file.push(row(151, 3500));
  assert.deepEqual(rowIds(await poll(10)), range(83));
  // Both reads request eight seconds. Only the second reaches the 57 rows.
  assert.deepEqual((await poll(990, 80)).records, []);
  assert.deepEqual(rowIds(await poll(1010)), [...range(140).slice(83), 151]);
  assert.deepEqual((await poll(1015)).records, []);
  assert.deepEqual(requests, [60, 4, 7, 8, 8, 8]);
});

test("a pending time hint cannot stand in for unread rows before an existing anchor", async () => {
  for (const [age, blocked, narrow, recheck] of [
    [7150, [810, 1810, 2810], 3900, 3940],
    [6500, [1250, 2250, 3250, 4250], 4600, 4650],
  ] as const) {
    const { file, row, poll, requests } = await recoveredByteCut(age);
    file.push(...range(140).map((i) => row(i, i < 83 ? 5000 : 6200, '"'.repeat(3000))));
    file.push(row(150, 3500));
    assert.deepEqual(rowIds(await poll(600)), range(83));
    for (const elapsed of blocked) {
      assert.deepEqual(rowIds(await poll(elapsed)), []);
    }
    // Even the ordinary two-second overlap can omit the 57 rows before the anchor.
    assert.deepEqual(rowIds(await poll(narrow)), []);
    assert.deepEqual(rowIds(await poll(recheck)), [...range(140).slice(83), 150]);
    assert.deepEqual(requests.slice(-2), [10, 11]);
    assert.deepEqual((await poll(recheck + 30)).records, []);
  }
});

test("a cut after a roll cannot prove a shorter overlapping shift", async () => {
  const { file, row, poll } = await recoveredByteCut(8000, undefined, 9);
  const copies = [file[1]!, file.at(-1)!];
  file.splice(-1, 0, row(204, 6990, "x".repeat(1_048_406)));
  file.push(row(205, 5000), row(206, 3500), ...copies);
  assert.deepEqual(rowIds(await poll(250)), [205, 206, 201, 203]);
  // Only 200 rolls off. Padding leaves 30 bytes of 206, so 201/203
  // could start the longer shift rather than prove the final two rows.
  file.push(row(207, -900));
  const cut = await poll(1005);
  assert.equal(cut.truncated, true);
  assert.deepEqual(rowIds(cut), []);
  assert.deepEqual(rowIds(await poll(1250)), [207]);
  assert.deepEqual((await poll(1320)).records, []);
});

test("a shortened prefix that also matches the signed suffix does not prove a roll", async () => {
  const { file, row, poll } = await recoveredByteCut();
  const copies = [file[0]!, file[1]!, file.at(-1)!];
  // Restoring the padding leaves 30 bytes of the second 200. The visible
  // 200/201/203 could be the original prefix, not the rolled suffix.
  file.splice(-1, 0, row(204, 6990, "x".repeat(1_048_371)));
  file.push(row(205, 5000), ...copies);
  assert.deepEqual(rowIds(await poll(250)), [205, 200, 201, 203]);
  const cut = await poll(1005);
  assert.equal(cut.truncated, true);
  assert.deepEqual(rowIds(cut), []);
  for (const elapsed of [1250, 1320, 1650]) {
    assert.deepEqual((await poll(elapsed)).records, []);
  }
  file.push(row(206, -1700));
  assert.deepEqual(rowIds(await poll(1780)), [206]);
  assert.deepEqual((await poll(1990)).records, []);
});

test("a late Driver cut cannot reopen a drained trailing response", async () => {
  const { file, row, poll } = await recoveredByteCut();
  file.push(...range(140).map((i) => row(i, 5000 + i * 5, '"'.repeat(3000))));
  assert.deepEqual(rowIds(await poll(250)), range(83));
  // The obstruction did not hide any part of the original response. The
  // stable prefix is unchanged both before and after the last 57 rows.
  file.push(row(204, 5800, "b".repeat(1024 * 1024)));
  const last = await poll(900);
  assert.equal(last.truncated, true);
  assert.deepEqual(rowIds(last), range(140).slice(83));
  for (const elapsed of [970, 1250, 1320, 3000, 3450, 3650]) {
    assert.deepEqual(rowIds(await poll(elapsed)), []);
  }
  file.push(row(205, -3700));
  assert.deepEqual(rowIds(await poll(3850)), [205]);
  assert.deepEqual((await poll(4250)).records, []);
});

test("an unfinished recovery response survives a shorter delivery without a time hint", async () => {
  for (const cutAt of [83, 100, 139]) {
    const { file, row, poll, requests } = await recoveredByteCut();
    const rows = range(140).map((i) => row(i, 5000, '"'.repeat(3000)));
    rows.splice(cutAt, 0, row(204, 6990, "x".repeat(1024 * 1024)));
    file.push(...rows);
    // Every numbered row shares a trailing timestamp inside the common overlap.
    assert.deepEqual(rowIds(await poll(250)), range(83));
    const partial = await poll(1005);
    assert.equal(partial.truncated, true);
    assert.deepEqual(rowIds(partial), range(cutAt).slice(83));
    const resumed = await poll(1250);
    assert.deepEqual(rowIds(resumed), range(140).slice(cutAt));
    assert.equal(resumed.truncated, false);
    assert.deepEqual(requests, [60, 4, 7, 8, 8]);
    for (const elapsed of [2250, 3250]) {
      assert.deepEqual((await poll(elapsed)).records, []);
    }
  }
});

test("a Driver cut remains visible when the same read also fills the response", async () => {
  for (const age of [6500, 5500]) {
    const { file, row, poll } = await recoveredByteCut();
    // The padding was outside the read that delivered row 203. At 250 ms it
    // leaves 30 bytes for row 150: a complete timestamp but only partial text.
    file.splice(-1, 0, row(204, 6700, "b".repeat(623_616)));
    file.push(...range(140).map((i) => row(i, 3000 + i * 5, '"'.repeat(3000))));
    file.push(row(150, age, "payload"), row(151, 3500));
    const first = await poll(250);
    assert.equal(first.truncated, true);
    assert.deepEqual(rowIds(first), range(83));
    const next = await poll(900);
    const restored = await poll(1400);
    const cleared = next.truncated ? restored : next;
    assert.equal(cleared.truncated, false);
    assert.equal(gapCount(cleared, "window_exceeded"), 1);
    assert.deepEqual([...rowIds(next), ...rowIds(restored)], [...range(140).slice(83), 150, 151]);
    assert.deepEqual((await poll(1900)).records, []);
    assert.deepEqual((await poll(2400)).records, []);
  }
});

test("a cut inside a timestamp can hide the last delivered group", async () => {
  const { file, row, poll, partialTimestamps } = await recoveredByteCut();
  // Six complete three-digit rows take 35 bytes each before padding. Leave
  // only ten bytes for the second occurrence's timestamp on the wider read.
  file.push(
    row(204, 6990, "b".repeat(1024 * 1024 - 6 * 35 - 10)),
    row(205, 3500),
    row(206, 5000),
    row(207, 5000, "c".repeat(600)),
  );
  assert.deepEqual(rowIds(await poll(250)), [205, 206, 207]);
  const blocked = await poll(1005);
  assert.deepEqual(partialTimestamps, [10]);
  assert.equal(blocked.records.length, 1);
  assert.equal(gapCount(blocked, "truncated"), 1);
  for (const elapsed of [1250, 1320, 1650]) {
    assert.deepEqual((await poll(elapsed)).records, []);
  }
  file.push(row(208, -1700));
  assert.deepEqual(rowIds(await poll(1780)), [208]);
  assert.deepEqual((await poll(1990)).records, []);
});

test("a rounded byte cut inside a delivered trailing group does not replay its prefix", async () => {
  const { file, row, poll, requests } = await recoveredByteCut();
  // Only the wider read includes the padding. Its byte limit splits the pair at 5000 ms.
  file.push(
    row(204, 6990, "b".repeat(1_048_000)),
    row(205, 3500),
    row(206, 5000),
    row(207, 5000, "c".repeat(600)),
  );
  assert.deepEqual(rowIds(await poll(250)), [205, 206, 207]);
  const blocked = await poll(1005);
  assert.equal(blocked.truncated, true);
  assert.deepEqual(rowIds(blocked), []);
  assert.equal(gapCount(blocked, "window_exceeded"), 0);
  for (const elapsed of [1250, 1320, 1650]) {
    assert.deepEqual((await poll(elapsed)).records, []);
  }
  assert.deepEqual(requests, [60, 4, 7, 8, 8, 8, 8]);
});

test("a byte cut after a verified trailing group still delivers a new copy", async () => {
  const { file, row, poll } = await recoveredByteCut();
  file.push(row(204, 6990, "b".repeat(1_048_000)), row(205, 3500), row(206, 5000));
  assert.deepEqual(rowIds(await poll(250)), [205, 206]);
  // The earlier copy proves the delivered boundary before the cut in row 207.
  file.push(row(206, 5000), row(207, 5000, "c".repeat(600)));
  const cut = await poll(1005);
  assert.equal(cut.truncated, true);
  assert.deepEqual(rowIds(cut), [206]);
  assert.deepEqual(rowIds(await poll(1250)), []);
});

async function trailingPage(cutAt: number) {
  const reader = await recoveredByteCut();
  const { file, row, poll } = reader;
  // The obstruction follows the entire stable prefix. All numbered rows are trailing.
  const rows = range(140).map((i) => row(i, 5000 + i * 5, '"'.repeat(3000)));
  rows.splice(110, 0, row(150, 6500));
  rows.splice(cutAt, 0, row(204, 7000, "x".repeat(1024 * 1024)));
  file.push(...rows);
  const first = await poll(250);
  assert.equal(first.truncated, true);
  assert.deepEqual(rowIds(first), range(83));
  const expected = range(140);
  expected.splice(110, 0, 150);
  return { ...reader, expected };
}

test("a byte cut can hide a pending trailing page without hiding any stable row", async () => {
  const { file, row, poll, requests, expected } = await trailingPage(0);
  for (const elapsed of [900, 970]) {
    const blocked = await poll(elapsed);
    assert.equal(blocked.truncated, true);
    assert.deepEqual(rowIds(blocked), []);
    assert.equal(gapCount(blocked, "window_exceeded"), 0);
  }
  const resumed = await poll(1250);
  assert.deepEqual(rowIds(resumed), expected.slice(83));
  assert.equal(resumed.truncated, false);
  assert.equal(gapCount(resumed, "window_exceeded"), 0);
  assert.deepEqual((await poll(1320)).records, []);
  assert.deepEqual(requests, [60, 4, 7, 8, 8, 8, 8]);
  file.push(row(151, -1400));
  assert.deepEqual(rowIds(await poll(1450)), [151]);
  assert.deepEqual((await poll(1650)).records, []);
});

test("a cut past the verified edge advances only through reachable pending rows", async () => {
  const { poll, expected } = await trailingPage(90);
  // The cut exposes seven unread rows but still hides the older row at offset 110.
  const partial = await poll(900);
  assert.equal(partial.truncated, true);
  assert.deepEqual(rowIds(partial), expected.slice(83, 90));
  assert.deepEqual(rowIds(await poll(970)), []);
  assert.deepEqual(rowIds(await poll(1250)), expected.slice(90));
  assert.deepEqual((await poll(1320)).records, []);
});

test("post-cut Follow keeps the page position when a pending row is unavailable", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const core = [...prefix, row("C", 3)];
  assert.deepEqual(await reader.shown(core), ["C"]);
  const rows = range(140).map((i) => row(`row=${i}; ${'"'.repeat(3000)}`, 3 + i / 200));
  // D is visible beyond the first response cut, but not on the continuation.
  const wider = [...core, ...rows.slice(0, 110), row("D", 6.5), ...rows.slice(110)];
  const first = await reader.poll(wider, { elapsed: 250 });
  assert.ok(first.truncated && rowIds(first).length > 0 && rowIds(first).length < 110);
  const narrow = [...core, ...rows];
  const second = await reader.poll(narrow, { elapsed: 900 });
  // This fixed response omits D even though the widened request covers it.
  assert.equal(reader.requests.at(-1)?.sinceSeconds, 8);
  assert.deepEqual([...rowIds(first), ...rowIds(second)], range(140));
  assert.equal(gapCount(second, "window_exceeded"), 1);
  assert.deepEqual((await reader.poll(narrow, { elapsed: 970 })).records, []);
});

test("post-cut Follow uses fetched evidence at the original row indices", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const core = [...prefix, row("  false,", 3)];
  await reader.poll(core);
  // The restored bracket opens an array before a previously delivered continuation.
  const page = await reader.poll([
    ...prefix,
    row("[", 5),
    core[2]!,
    row("  true,", 5),
    row("]", 5),
    row("ready", 5),
  ]);
  assert.deepEqual(messages(page), ["ready"]);
  assert.equal(page.withheld, 2);
});

test("post-cut history cannot displace a pending response page", async () => {
  const { reader, row, prefix } = await boundedByteCut();
  const rows = range(140).map((i) => row(`row=${i + 2}; ${'"'.repeat(3000)}`, 3 + i / 200));
  const first = await reader.poll([...prefix, ...rows]);
  assert.ok(first.truncated && rowIds(first).length > 0);
  const wider = [...prefix, row("row=999; history", 5), ...rows];
  const next = await reader.poll(wider);
  assert.deepEqual(
    [...rowIds(first), ...rowIds(next)],
    range(rows.length).map((i) => i + 2),
  );
  assert.deepEqual((await reader.poll(wider)).records, []);
});

test("container clock rollover retains progress until a Driver byte cut clears", async () => {
  const reader = pollReader();
  const now = Date.parse("2026-09-30T12:10:00Z");
  const rows = [0, 2, 1, 3].map((ms, i) => ({ time: iso(now + ms), raw: `row=${i}; event` }));
  const cut = { truncated: true };
  const first = await reader.poll(rows, cut);
  assert.deepEqual(rowIds(first), [0, 1, 2]);
  for (const elapsed of [500, 1500, 3500]) {
    const replay = await reader.poll(rows, { ...cut, elapsed });
    assert.deepEqual(rowIds(replay), []);
    assert.equal(gapCount(replay, elapsed < 3500 ? "truncated" : "window_exceeded"), 1);
  }
  assert.equal(reader.position.lastTime, null);
  const next = await reader.poll([{ time: iso(now + 4000), raw: "row=4; new" }], { elapsed: 4500 });
  assert.deepEqual(rowIds(next), [4]);
});

test("container clock rollover skips a repeated byte cut inside the overlap", async () => {
  const reader = pollReader();
  const start = Date.parse("2026-09-30T12:09:50Z");
  const cut = [10, 5, 4].map((second, index) => ({
    time: iso(start + second * 1000),
    raw: `row=${index}; event`,
  }));
  assert.deepEqual(rowIds(await reader.poll(cut, { truncated: true })), [0, 1]);
  // Resetting too early would put second 10 back in the next read.
  const recent = await reader.poll(cut, { truncated: true, elapsed: 500 });
  assert.deepEqual(rowIds(recent), []);
  assert.equal(gapCount(recent, "truncated"), 1);
  // Even the earlier partial row is newer than the next read's floor (second 3).
  const stalled = await reader.poll(cut, { truncated: true, elapsed: 3500 });
  assert.deepEqual(
    stalled.records.map((record) => [
      record.type === "gap" ? record.reason : record.type,
      record.time,
    ]),
    [["window_exceeded", cut[2]!.time]],
  );
  const next = await reader.poll([{ time: iso(start + 14_000), raw: "row=3; new" }], {
    elapsed: 4500,
  });
  assert.equal(reader.requests.at(-1)?.sinceSeconds, 3);
  assert.deepEqual(rowIds(next), [3]);
});

test("container log polls discard the time bound on a mid-read instance change", async () => {
  const now = Date.parse("2026-09-30T12:10:00Z");
  const rows = [{ time: iso(now - 1500), raw: "row=1; replacement" }];
  for (const change of ["uid", "restart"]) {
    const reader = pollReader();
    await reader.poll([{ time: iso(now - 500), raw: "row=0; initial" }], {
      query: { sinceSeconds: 1 },
    });
    const uid = randomUUID();
    const stream = change === "uid" ? { podUid: uid } : { restartCount: 1 };
    const replaced = await reader.poll(rows, { stream });
    assert.equal(gapCount(replaced, "stream_replaced"), 1);
    assert.deepEqual(rowIds(replaced), [1]);
    const pod = change === "uid" ? { uid } : { restartCount: 1 };
    assert.deepEqual((await reader.poll(rows, { pod })).records, []);
  }
});

test("container log polls advance past a Driver cut without widening the requested window", async () => {
  const reader = pollReader();
  const start = Date.parse("2026-09-30T12:10:00Z");
  const rows = [-1000, -900, -800, -700, -1100, 0, 100].map((ms, i) => ({
    time: iso(start + ms),
    raw: `row=${i}; event`,
  }));
  const tailLines = 6;
  const cut = await reader.poll(rows.slice(0, 4), {
    query: { sinceSeconds: 1, tailLines },
    truncated: true,
  });
  assert.deepEqual(rowIds(cut), [0, 1, 2]);
  // The tail rolls past row 0. The overlap now includes row 4, which was
  // outside the original second despite occurring after the cut row.
  const next = await reader.poll(rows.slice(1), { query: { tailLines }, elapsed: 200 });
  assert.deepEqual(rowIds(next), [3, 5, 6]);
});

test("container clock rollover keeps a confirmed tail through a quiet poll", async () => {
  const reader = pollReader();
  const start = Date.parse("2026-09-30T12:09:57Z");
  const rows = [3, 1, 2, 1.5].map((second, index) => ({
    time: iso(start + second * 1000),
    raw: `row=${index}; event`,
  }));
  assert.deepEqual(rowIds(await reader.poll(rows.slice(0, 3))), [0, 1, 2]);
  assert.deepEqual((await reader.poll(rows.slice(1, 3))).records, []);
  assert.deepEqual(rowIds(await reader.poll(rows.slice(1))), [3]);
  assert.deepEqual((await reader.poll(rows.slice(1))).records, []);
});

test("container log polls resume bounded reads when a roll restores ordered progress", async () => {
  const reader = pollReader();
  const now = Date.parse("2026-09-30T12:10:00Z");
  const rows = [-2000, -4000, -3000, 0].map((ms, i) => ({
    time: iso(now + ms),
    raw: `row=${i}; event`,
  }));
  await reader.poll(rows.slice(0, 3), { query: { sinceSeconds: 3600 } });
  assert.deepEqual(rowIds(await reader.poll(rows.slice(1))), [3]);
  const quiet = await reader.poll(rows.slice(-1), { elapsed: 1000 });
  assert.equal(reader.requests.at(-1)?.sinceSeconds, 3);
  assert.deepEqual(quiet.records, []);
});

test("container log polls keep a reordered prefix across an empty read until replacement", async () => {
  const reader = pollReader();
  const start = Date.parse("2026-09-30T12:09:50Z");
  const rows = [10, 5].map((second, i) => ({
    time: iso(start + second * 1000),
    raw: `row=${i}; event`,
  }));
  assert.deepEqual(rowIds(await reader.poll(rows)), [0, 1]);
  const quiet = await reader.poll([]);
  assert.deepEqual(rowIds(await reader.poll(rows)), []);
  assert.deepEqual(quiet.records, []);
  rows.push({ time: iso(start + 6000), raw: "row=2; appended" });
  assert.deepEqual(rowIds(await reader.poll(rows)), [2]);

  // An empty response that reports a restart must not carry the old position.
  const replaced = await reader.poll([], { stream: { restartCount: 1 } });
  assert.equal(gapCount(replaced, "stream_replaced"), 1);
  assert.deepEqual(rowIds(await reader.poll(rows, { pod: { restartCount: 1 } })), [0, 1, 2]);
});

test("container clock rollover keeps the quiet overlap on an initially empty relative read", async () => {
  const reader = pollReader();
  await reader.poll([], { query: { sinceSeconds: 1 } });
  // The Driver is two seconds behind the controller, and logged after the first read.
  const time = new Date(reader.position.issuedAt - 1900).toISOString();
  const next = await reader.poll([{ time, raw: "row=0; new" }], { elapsed: 200 });
  assert.equal(reader.requests.at(-1)?.sinceSeconds, 3);
  assert.deepEqual(rowIds(next), [0]);
});

test("container clock rollover issues reusable cursors for long names and irregular timestamps", async () => {
  const reader = pollReader();
  const pod = { name: "a".repeat(253), container: "b".repeat(253), uid: randomUUID() };
  const now = Date.now();
  const group = (offset: number) =>
    range(16).map((i) => ({ time: iso(now + offset), raw: `row=${i}; event` }));
  const initial = group(-1000);
  await reader.poll(initial, { pod });
  const reordered = [...initial, ...group(0), ...group(-500)];
  const page = await reader.poll(reordered, { pod });
  assert.ok(page.cursor && page.cursor.split(".")[1]!.length <= 1900);
  assert.deepEqual((await reader.poll(reordered, { pod })).records, []);

  const irregular = pollReader();
  const row = [{ time: "2026-09-30T12:00:00+00:00", raw: "row=0; ready" }];
  await irregular.poll(row);
  assert.ok(irregular.position);
});

test("container log polls bound the cursor after hash recovery on a growing page", async () => {
  const time = "2026-09-30T12:09:59.123456789Z";
  const anchors = [pemBegin, pemEnd, ...range(14).map((i) => `anchor ${i}`)].map((raw) => ({
    time,
    raw,
  }));
  const row = (id: number, stamp = time) => ({
    time: stamp,
    raw: `[info] row=${id}; process arguments: ${'"'.repeat(3000)}`,
  });
  const rows = range(150).map((i) => row(i));
  // With 48 UID characters the second cut needs compaction; with 64 both do.
  for (const length of [48, 64]) {
    const reader = pollReader();
    const pod = {
      name: "a".repeat(253),
      container: "b".repeat(253),
      uid: "c".repeat(length),
      restartCount: 123,
    };
    // A clipped group can identify distinct new text by hash, but not by position.
    await reader.poll(anchors, { pod, query: { tailLines: anchors.length } });
    const options = { pod, query: { tailLines: 250 } };
    const first = await reader.poll([...anchors, ...rows], options);
    assert.ok(first.cursor && first.cursor.split(".")[1]!.length <= 1900);
    const grown = [
      ...anchors,
      ...rows,
      ...range(4).map((i) => row(150 + i, iso(Date.parse(time) - 10))),
      row(154),
    ];
    assert.ok(rawBytes(grown) < 1024 * 1024);
    const second = await reader.poll(grown, options);
    assert.equal(second.truncated, true);
    assert.ok(second.cursor && second.cursor.split(".")[1]!.length <= 1900);
    // A v2 reader must see incomplete history, never a null count or positional proof.
    const wire = cursorPayload(second.cursor);
    assert.ok(typeof wire === "object" && wire !== null && "fn" in wire);
    assert.ok(typeof wire.fn === "number" && wire.fn > reader.position.lastHashes.length);
    assert.ok(!("fc" in wire) || wire.fc !== true);
    assert.equal(reader.position.frontierCount, null);
    const last = await reader.poll(grown, options);
    assert.deepEqual([...rowIds(first), ...rowIds(second), ...rowIds(last)], range(155));
    const rolled = await reader.poll([...grown.slice(1), row(155)], options);
    assert.deepEqual(rowIds(rolled), [155]);

    // Neither compaction nor a later same-time roll proves a forgotten row new.
    for (const cursor of [second.cursor, rolled.cursor]) {
      assert.ok(cursor);
      const changed = await reader.poll([rows[0]!, row(156, iso(reader.position.issuedAt))], {
        pod,
        query: { ...options.query, cursor },
      });
      assert.deepEqual(rowIds(changed), [156]);
      assert.equal(gapCount(changed, "window_exceeded"), 1);
    }
  }
});

test("container log polls deliver appends older than a preexisting cursor", async (t) => {
  freezeClock(t);
  const route = await logsRoute({ label: "container-clock-overlap" });
  const start = Date.now() - 1000;
  const row = (n: number, ms: number) => ({ time: iso(start + ms), raw: `row=${n}; event` });
  route.state.lines = [row(0, 1)];
  const initial = await readPage(route, {});
  route.state.lines.push(row(1, -1), row(2, 1));
  const stepped = await readPage(route, { cursor: initial.data.cursor });
  assert.deepEqual(rowIds(stepped.data), [1, 2]);
  // Earlier than the prior delivered line, but still inside the read window.
  route.state.lines.push(row(3, -1500));
  const appended = await readPage(route, { cursor: stepped.data.cursor });
  assert.deepEqual(rowIds(appended.data), [3]);
  const repeated = await readPage(route, { cursor: appended.data.cursor });
  assert.deepEqual(repeated.data.records, []);
  route.state.lines = [row(3, -1500), row(4, -1400), row(5, -1300)];
  const rolled = await readPage(route, { cursor: repeated.data.cursor });
  assert.deepEqual(rowIds(rolled.data), [4, 5]);
  const stable = await readPage(route, { cursor: rolled.data.cursor });
  assert.deepEqual(rowIds(stable.data), []);
});

test("container log polls preserve progress across a page cut after a clock step back", async () => {
  const route = await logsRoute({
    label: "container-clock-step-cut",
    state: { podUid: randomUUID(), restartCount: 123 },
    wrap(driver) {
      const describe = driver.describeAgentRuntime!.bind(driver);
      const name = "a".repeat(253);
      const container = "b".repeat(253);
      return {
        ...driver,
        async describeAgentRuntime(...args) {
          const described = await describe(...args);
          return {
            ...described,
            pods: described.pods.map((p) => ({
              ...p,
              name,
              containers: p.containers.map((c) => ({ ...c, name: container })),
            })),
            sources: described.sources.map((s) => ({
              ...s,
              pods: s.pods.map((p) => ({ ...p, name, container })),
            })),
          };
        },
      };
    },
  });
  const now = Date.now();
  const stamp = (ms: number) => iso(now + ms).replace("Z", "123456Z");
  const anchors = [
    { time: stamp(-1300), raw: pemBegin },
    { time: stamp(-1250), raw: pemEnd },
    ...range(16).map((i) => ({ time: stamp(-1200), raw: `row=${250 + i}; anchor` })),
  ];
  route.state.lines = anchors;
  const initial = await readPage(route, { tailLines: 250 });
  const rows = Array.from({ length: 200 }, (_, i) => ({
    time: stamp(-1000),
    raw: `[info] row=${i}; process arguments: ${'"'.repeat(3000)}`,
  }));
  route.state.lines = [...anchors, ...rows];
  const result = await drain(route, {
    tailLines: 250,
    cursor: initial.data.cursor,
    onPage(response, page) {
      assert.ok(response.data.cursor && response.data.cursor.split(".")[1]!.length <= 1900);
      if (page === 0) {
        assert.equal(response.data.truncated, true);
        route.state.lines.push({ time: iso(now - 1300), raw: "row=200; appended" });
        assert.ok(rawBytes(route.state.lines) < 1024 * 1024);
      }
    },
  });
  assert.ok(result.pages >= 3);
  assert.deepEqual(result.rows, range(201));
  const repeated = await readPage(route, { cursor: result.cursor, tailLines: 250 });
  assert.deepEqual(rowIds(repeated.data), []);
});

test("runtime container checkpoint suffixes survive append-only growth to a full tail", async () => {
  for (const { tail, identical } of [
    { tail: 100, identical: false },
    { tail: 300, identical: false },
    { tail: 100, identical: true },
  ]) {
    const cursorSecret = randomBytes(32).toString("hex");
    const route = await logsRoute({
      label: "wire-budget-growing-tail",
      agentRuntimeLogs: { enabled: true, cursorSecret },
    });
    const time = iso(Date.now() - 1000);
    const row = (index: number, large = false) => ({
      time,
      raw:
        large && tail === 300
          ? `[info] row=${index}; process arguments: ${'"'.repeat(3000)}`
          : gatewayJson(
              `row=${identical ? 7 : index}; ${large || identical ? '--option="value" '.repeat(500) : "anchor"}`,
            ),
    });
    route.state.lines = Array.from({ length: 20 }, (_, index) => row(index));
    const prime = await readPage(route, { tailLines: tail });
    const baseline = rowIds(prime.data);
    assert.equal(baseline.length, 20, "the baseline exceeds the retained frontier hash history");
    route.state.lines.push(
      ...Array.from({ length: tail - 21 }, (_, index) => row(index + 20, true)),
    );
    assert.ok(rawBytes(route.state.lines) < 1024 * 1024);
    let cuts = 0;
    const walked = await drain(route, {
      tailLines: tail,
      cursor: prime.data.cursor,
      async onPage(response, page, progress) {
        assert.ok(response.data.cursor && response.data.cursor.length <= 2048);
        cuts += response.data.truncated ? 1 : 0;
        if (identical && page > 0) {
          assert.ok(
            gapCount(response.data, "window_exceeded") > 0,
            "full identical-value windows retain the conservative gap even when their checkpoint drains",
          );
        }
        if (page === 0) {
          assert.equal(
            response.data.truncated,
            true,
            "the short window must cut the serialized page",
          );
          if (tail === 100 && !identical) {
            // The previous compact cursor had ten window entries and no inherited proof.
            const payload = cursorPayload(response.data.cursor);
            assert.ok(typeof payload === "object" && payload !== null && "cw" in payload);
            assert.ok(Array.isArray(payload.cw));
            const window: unknown[] = payload.cw;
            if (window.length === 11) {
              window.pop();
            }
            const legacyPayload = Buffer.from(JSON.stringify(payload)).toString("base64url");
            const mac = createHmac("sha256", cursorSecret)
              .update("occ-runtime-logs-cursor\0v2\0")
              .update(legacyPayload)
              .digest("base64url");
            const legacy = await readPage(
              route,
              { tailLines: 100, cursor: `v2.${legacyPayload}.${mac}` },
              "legacy windows remain usable on their stable short source",
            );
            const seenCount = baseline.length + progress.lines.length;
            assert.deepEqual(
              rowIds(legacy.data),
              Array.from({ length: 99 - seenCount }, (_, index) => index + seenCount),
            );
          }
          route.state.lines.push(row(tail - 1, true));
        }
      },
    });
    const seen = [...baseline, ...walked.rows];
    const cursor = walked.cursor;
    assert.deepEqual(
      seen,
      range(tail).map((index) => (identical ? 7 : index)),
    );
    const replay = await readPage(route, { tailLines: tail, cursor });
    assert.deepEqual(rowIds(replay.data), []);
    if (tail === 300) {
      assert.ok(cuts >= 2, "positional proof survives multiple full-tail cuts");
    }
  }
});

test("container byte-cut checkpoints retain untimed progress or advance mixed windows", async () => {
  for (const mixed of [false, true]) {
    const route = await logsRoute({ label: "container-untimed-driver-cut" });
    const count = 330;
    const started = Date.now() - 40_000;
    route.state.lines = [
      ...Array.from({ length: count }, (_, index) => ({
        time: mixed && index > 0 ? iso(started + index * 118) : null,
        raw: `[info] row=${index}; process arguments: ${'"'.repeat(3000)}`,
      })),
      { time: null, raw: "partial trailing row" },
    ];
    route.state.truncated = true;
    assert.ok(rawBytes(route.state.lines) < 1024 * 1024);
    const walked = await walkPages(route, {
      tailLines: 1000,
      completion: "the complete fetched prefix",
      complete: (_response, progress) => progress.lines.length >= count,
      onPage(response) {
        assert.equal(response.data.truncated, true, "the underlying Driver cut remains visible");
        assert.ok(
          rowIds(response.data).length > 0,
          "each wire cut advances through the complete fetched prefix",
        );
      },
    });
    const seen = walked.rows;
    const pages = walked.pages;
    const drained = walked.response.data;
    let cursor = walked.cursor;
    assert.ok(pages > 1);
    assert.deepEqual(seen, range(count));
    if (mixed) {
      assert.ok(
        gapCount(drained, "window_exceeded") > 0,
        "timed advancement explicitly resets the uncertain window",
      );
      await readPage(route, { tailLines: 1000, cursor });
      const resumedRead = route.calls.filter((call) => call.operation === "read").at(-1);
      assert.ok(resumedRead?.sinceSeconds !== undefined);
      assert.ok(
        Number.isInteger(resumedRead.sinceSeconds) && resumedRead.sinceSeconds <= 10,
        "the supported Driver receives a recent floor instead of rereading the entire old byte-cut window",
      );
      continue;
    }
    for (let poll = 0; poll < 2; poll += 1) {
      const replay = await readPage(route, { tailLines: 1000, cursor });
      assert.equal(
        messages(replay.data).length,
        0,
        "a stable byte-truncated window cannot replay its consumed untimed prefix",
      );
      assert.equal(replay.data.truncated, true);
      cursor = replay.data.cursor;
    }
  }
});

test("runtime container wire budgeting handles empty, single and grouped withheld pages", async () => {
  const route = await logsRoute({ label: "wire-budget-boundaries" });
  const row = (raw: string, index = 0) => ({ raw, time: iso(Date.now() - 1000 + index) });
  for (const lines of [
    [],
    [row(gatewayJson(`single 网络🙂 ${'--option="value" '.repeat(500)}`))],
  ]) {
    route.state.lines = lines;
    const response = await readPage(route, { tailLines: 200 });
    assert.equal(response.data.truncated, false);
    assert.equal(lineRecords(response.data).length, lines.length);
  }
  route.state.lines = Array.from({ length: 80 }, (_, index) =>
    row(JSON.stringify({ ordinary_metadata: "diagnostic ".repeat(900) }), index),
  );
  const withheld = await readPage(route, { tailLines: 200 });
  assert.equal(
    withheld.data.truncated,
    false,
    "a compact withheld run fits even when its input is large",
  );
  assert.equal(withheld.data.withheld, 80);
  const [record] = withheld.data.records;
  assert.ok(record?.type === "withheld");
  assert.equal(record.count, 80);
  const replay = await readPage(route, { cursor: withheld.data.cursor });
  assert.deepEqual(replay.data.records, []);
});

test("a full 1 MiB container window is cut after sanitizing it once", async (t) => {
  // With tailLines=1000 a chatty container fills the kubelet's 1 MiB read on every
  // poll: twice what one 512 KiB page may carry. Choosing the cut must not sanitize
  // the window again for each candidate prefix (a binary search did about five
  // window sanitizations per poll). Sanitizing a line classifies it (one JSON.parse of
  // the raw line) and redacts its message (one argv split of the message text), so
  // call-through spies on both count per-line work without depending on runner load.
  // Every spied call returns the real result.
  const started = Date.parse("2026-09-30T12:00:00Z");
  const lines = Array.from({ length: 1000 }, (_, index) => ({
    time: iso(started + index),
    raw: gatewayJson(`row=${index}; ${"diagnostic detail ".repeat(56)}`),
  }));
  assert.ok(lines.reduce((sum, { raw }) => sum + Buffer.byteLength(raw), 0) > 1024 * 1024);
  const stream: RuntimeLogStream = {
    source: "gateway",
    pod: "gateway-test-0",
    container: "gateway",
  };
  const raws = new Set(lines.map(({ raw }) => raw));
  const texts = new Set(
    lines.map(({ raw }) => {
      const value: unknown = JSON.parse(raw);
      assert.ok(typeof value === "object" && value !== null && "message" in value);
      assert.equal(typeof value.message, "string");
      return value.message;
    }),
  );
  const parse = t.mock.method(JSON, "parse");
  const split = t.mock.method(String.prototype, "split");
  const work = async (run: () => unknown) => {
    parse.mock.resetCalls();
    split.mock.resetCalls();
    await run();
    return {
      classified: parse.mock.calls.filter(
        ({ arguments: [text] }) => typeof text === "string" && raws.has(text),
      ).length,
      redacted: split.mock.calls.filter((call) => texts.has(String(call.this))).length,
    };
  };
  // The Driver's byte cut drops the final, partial line before any classification.
  const complete = lines.slice(0, -1);
  const evidence = await work(() => runtimeLogEvidence(complete));
  const once = await work(() => sanitizeRuntimeLogChunk({ stream, lines, truncated: true }));
  // The proxies hold: one sanitization classifies and redacts each complete line once,
  // and the evidence pass classifies without redacting.
  assert.deepEqual(once, { classified: complete.length, redacted: complete.length });
  assert.equal(evidence.redacted, 0);
  let page: RuntimeLogPage | undefined;
  const cut = await work(async () => {
    page = await pollReader().poll(lines, { truncated: true });
  });
  assert.ok(page);
  const delivered = lineRecords(page).length;
  assert.equal(page.truncated, true);
  assert.ok(delivered > 300 && delivered < 999, `${delivered} lines delivered`);
  assert.ok(Buffer.byteLength(JSON.stringify(page), "utf8") <= 512 * 1024);
  // The fetched safety evidence classifies every complete line once; the prefix
  // builds then share one sanitization. Both bounds are exact today: classifying or
  // redacting even the delivered prefix once more adds at least 300 lines.
  assert.ok(
    cut.classified <= evidence.classified + once.classified,
    `the cut page classified ${cut.classified} window lines; the evidence pass and one sanitization classify ${evidence.classified + once.classified}`,
  );
  assert.ok(
    cut.redacted <= once.redacted,
    `the cut page redacted ${cut.redacted} window messages; one sanitization redacts ${once.redacted}`,
  );
});

test("the page budget measures every page it returns, whatever its prefix estimate", async () => {
  const { boundedRuntimeLogPage } =
    await import("../../packages/occ/src/runtime-logs/page-budget.ts");
  const stream: RuntimeLogStream = {
    source: "gateway",
    pod: "gateway-test-0",
    container: "gateway",
  };
  const [record] = sanitizeRuntimeLogChunk({
    stream,
    lines: [{ time: null, raw: "sample diagnostic" }],
    truncated: false,
  }).records;
  assert.ok(record?.type === "line");
  const line = (index: number) => ({ ...record, message: `${index}`.padEnd(1000, "x") });
  // `grow` bytes of cursor per delivered line defeat the estimate, which reads only
  // record sizes; `skip` drops records so they no longer account for every line.
  const budget = ({
    count,
    grow = 0,
    skip = false,
  }: {
    count: number;
    grow?: number;
    skip?: boolean;
  }) => {
    let builds = 0;
    const page = boundedRuntimeLogPage(count, (end) => {
      builds += 1;
      return {
        revisionId: "revision-test",
        source: "gateway",
        stream,
        observedAt: "2026-09-30T12:10:00.000Z",
        records: Array.from({ length: end }, (_, index) => line(index)).filter(
          (_, index) => !skip || index % 2 === 0,
        ),
        withheld: 0,
        truncated: end < count,
        cursor: "c".repeat(64 + grow * end),
      };
    });
    return { page, builds, bytes: Buffer.byteLength(JSON.stringify(page), "utf8") };
  };
  const estimated = budget({ count: 1000 });
  const missed = budget({ count: 1000, grow: 64 });
  const unaccounted = budget({ count: 1000, skip: true });
  // A sound estimate costs the full, empty and estimated builds.
  assert.equal(estimated.builds, 3);
  for (const { page, builds, bytes } of [estimated, missed, unaccounted]) {
    assert.ok(bytes <= 512 * 1024 - 64, `${bytes} bytes`);
    assert.ok(page.records.length > 0 && page.truncated);
    assert.ok(builds <= 13, `${builds} builds`);
  }
  // A missed estimate falls back to the search below it rather than returning it.
  assert.ok(missed.builds > 3);
  assert.ok(missed.page.records.length < estimated.page.records.length);
});

// 60 rows of about 8.5 KiB at one time (or untimed): a 60-line tail is cut.
function wireContainerRows(time: string | null, count = 60) {
  return Array.from({ length: count }, (_, index) => ({
    time,
    raw: gatewayJson(wireContainerMessage(index)),
  }));
}
function wireContainerMessage(index: number) {
  return `row=${index}; diagnostic ${'--option="value" '.repeat(500)}`;
}
const recently = () => iso(Date.now() - 1000);

test("container byte-window checkpoints drain full same-time and untimed tails", async () => {
  for (const time of [recently(), null]) {
    const route = await logsRoute({ label: "container-window" });
    route.state.lines = wireContainerRows(time);
    const { rows, cursor, pages } = await drain(route, {
      tailLines: 60,
      onPage(response, page) {
        if (page === 0) {
          const firstCount = lineRecords(response.data).length;
          assert.ok(firstCount > 16 && firstCount < 60);
          assert.equal(response.data.truncated, true);
        }
        advances(response);
      },
    });
    assert.ok(pages > 0, "expected a first page");
    assert.deepEqual(rows, range(60));
    const replay = await readPage(route, { tailLines: 60, cursor });
    assert.equal(lineRecords(replay.data).length, 0);
  }
});

test("container byte-window changes expose a fresh snapshot and fitting untimed progress", async () => {
  for (const changed of ["value", "tail", "buffer"]) {
    const route = await logsRoute({ label: "container-window-change" });
    route.state.lines = wireContainerRows(null);
    const first = await cutPage(route, { tailLines: 60 });
    if (changed === "value") {
      route.state.lines[59] = {
        time: null,
        raw: JSON.stringify({ level: "info", message: "changed suffix" }),
      };
    }
    if (changed === "buffer") {
      route.state.lines.splice(25);
    }
    const tailLines = changed === "tail" ? 25 : 60;
    const next = await readPage(route, { tailLines, cursor: first.data.cursor });
    assert.ok(gapCount(next.data, "window_exceeded") > 0, changed);
    assert.ok(lineRecords(next.data).length > 0, changed);
    if (changed !== "value") {
      assert.equal(next.data.truncated, false);
      const replay = await readPage(route, { tailLines, cursor: next.data.cursor });
      assert.equal(lineRecords(replay.data).length, 0, changed);
    }
  }
});

test("container byte-window checkpoints retain the pre-cut deduplication baseline", async () => {
  const route = await logsRoute({ label: "container-window-baseline" });
  const time = recently();
  const anchor = { time, raw: gatewayJson("previous diagnostic") };
  route.state.lines = [anchor];
  const initial = await readPage(route, { tailLines: 100 });
  assert.deepEqual(messages(initial.data), ["previous diagnostic"]);
  route.state.lines = [anchor, ...wireContainerRows(iso(Date.parse(time) + 1))];
  const { rows } = await drain(route, {
    tailLines: 100,
    cursor: initial.data.cursor,
    onPage(response) {
      assert.ok(messages(response.data).every((message) => message !== "previous diagnostic"));
    },
  });
  assert.deepEqual(rows, range(60));

  // An empty replacement cannot prove that a restored anchor is new.
  const first = await cutPage(route, { tailLines: 100, cursor: initial.data.cursor });
  route.state.lines = [];
  const empty = await readPage(route, { tailLines: 100, cursor: first.data.cursor });
  const stillEmpty = await readPage(route, { tailLines: 100, cursor: empty.data.cursor });
  assert.deepEqual(stillEmpty.data.records, []);
  route.state.lines = [anchor];
  const restored = await readPage(route, { tailLines: 100, cursor: empty.data.cursor });
  assert.deepEqual(lineRecords(restored.data), []);
});

test("container log polls keep the delivered frontier after a shortened overlap", async () => {
  const route = await logsRoute({ label: "container-short-overlap" });
  const start = Date.now() - 1000;
  const rows = wireContainerRows(iso(start)).map((line, i) => ({ ...line, time: iso(start + i) }));
  route.state.lines = rows;
  const first = await cutPage(route, { tailLines: 100 });
  route.state.lines = rows.slice(0, 1);
  const short = await readPage(route, { tailLines: 100, cursor: first.data.cursor });
  assert.deepEqual(rowIds(short.data), []);
  route.state.lines = rows;
  const next = await readPage(route, { tailLines: 100, cursor: short.data.cursor });
  assert.deepEqual([...rowIds(first.data), ...rowIds(next.data)], range(60));
});

test("container byte-window progress does not cross UID or restart changes", async () => {
  for (const changed of ["uid", "restart"]) {
    const route = await logsRoute({ label: "container-window-instance" });
    route.state.lines = wireContainerRows(recently());
    const first = await cutPage(route, { tailLines: 60 });
    if (changed === "uid") {
      route.state.podUid = randomUUID();
    } else {
      route.state.restartCount += 1;
    }
    const next = await readPage(route, { tailLines: 60, cursor: first.data.cursor });
    assert.ok(gapCount(next.data, "stream_replaced") > 0);
    assert.ok(messages(next.data).some((message) => message.startsWith("row=0;")));
  }
});

test("container changed byte-windows keep PEM masking conservative", async () => {
  const route = await logsRoute({ label: "container-window-pem" });
  const time = recently();
  route.state.lines = wireContainerRows(time);
  const first = await cutPage(route, { tailLines: 60 });
  route.state.lines[30] = { time, raw: pemBegin };
  route.state.lines[31] = { time, raw: syntheticPemTail };
  const replacement = await readPage(route, { tailLines: 60, cursor: first.data.cursor });
  assert.ok(gapCount(replacement.data, "window_exceeded") > 0);
  assertTailMasked(replacement.data);
  route.state.lines = [{ time: iso(Date.parse(time) + 1), raw: syntheticPemTail }];
  const carried = await readPage(route, { tailLines: 60, cursor: replacement.data.cursor });
  assertTailMasked(carried.data);
});

test("container byte-window baselines reset when the Driver observes an instance change during read", async () => {
  for (const changed of ["uid", "restart"]) {
    const route = await logsRoute({ label: "container-window-reread" });
    const { state } = route;
    const time = recently();
    state.lines = [
      {
        time: iso(Date.parse(time) + 100),
        raw: JSON.stringify({ level: "info", message: "prior instance" }),
      },
    ];
    const initial = await readPage(route, { tailLines: 60 });
    state.lines = wireContainerRows(time);
    if (changed === "uid") {
      state.readPodUid = randomUUID();
    } else {
      state.readRestartCount = 1;
    }
    const replaced = await cutPage(route, { tailLines: 60, cursor: initial.data.cursor });
    assert.ok(gapCount(replaced.data, "stream_replaced") > 0);
    if (changed === "uid") {
      assert.ok(state.readPodUid);
      state.podUid = state.readPodUid;
    } else {
      assert.ok(state.readRestartCount !== undefined);
      state.restartCount = state.readRestartCount;
    }
    const rest = await readPage(route, { tailLines: 60, cursor: replaced.data.cursor });
    assert.deepEqual([...rowIds(replaced.data), ...rowIds(rest.data)], range(60));
  }
});

test("container expanded byte-windows preserve valid conservative PEM cursors", async () => {
  for (const changed of ["expanded", "empty"]) {
    const route = await logsRoute({ label: "container-window-recovery" });
    const time = recently();
    route.state.lines = [{ time: iso(Date.parse(time) - 2000), raw: pemEnd }];
    const prime = await readPage(route, { tailLines: 60 });
    const older = Array.from({ length: 100 }, (_, i) => ({
      time: iso(Date.parse(time) - 1000),
      raw: `[info] older row=${i}; diagnostic ${'"a" '.repeat(1000)}`,
    }));
    const current = wireContainerRows(time);
    route.state.lines = [...older, ...current];
    const first = await cutPage(route, { tailLines: 60, cursor: prime.data.cursor });
    if (changed === "empty") {
      route.state.lines = [];
    }
    const { lines, cursor } = await drain(route, {
      tailLines: 160,
      cursor: first.data.cursor,
      message: "recovery must not poison the next signed cursor",
    });
    const seen = lines.map(({ message }) => message.split(";", 1)[0]);
    if (changed === "expanded") {
      assert.deepEqual(seen, [
        ...older.map(({ raw }) => raw.split(";", 1)[0]),
        ...current.map((_, index) => wireContainerMessage(index).split(";", 1)[0]),
      ]);
    } else {
      assert.equal(seen.length, 0);
    }
    const replay = await readPage(route, { tailLines: 160, cursor });
    assert.equal(lineRecords(replay.data).length, 0);
  }
});

test("container empty checkpoint recovery suppresses the next single untimed snapshot", async () => {
  const route = await logsRoute({ label: "container-empty-window" });
  route.state.lines = wireContainerRows(null);
  const first = await cutPage(route, { tailLines: 60 });
  route.state.lines = [];
  const empty = await readPage(route, { tailLines: 60, cursor: first.data.cursor });
  assert.equal(lineRecords(empty.data).length, 0);
  route.state.lines = [{ time: null, raw: gatewayJson("worker ready") }];
  const single = await readPage(route, { tailLines: 60, cursor: empty.data.cursor });
  const delivered = lineRecords(single.data);
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0]?.message === "worker ready", "expected the new untimed line");
  const replay = await readPage(route, { tailLines: 60, cursor: single.data.cursor });
  assert.equal(lineRecords(replay.data).length, 0);
});

// The Driver fakes below cut lines against the clock, as kubelet `sinceSeconds` does. The
// clock is frozen so the windows do not depend on how long the host takes between reads.
function freezeClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
}

test("container checkpoints preserve the existing overlap through backend processing delay", async (t) => {
  freezeClock(t);
  let calls = 0;
  const route = await logsRoute({
    label: "container-processing-delay",
    wrap: (underlying) => {
      assert.ok(underlying.readAgentRuntimeLogs);
      const read = underlying.readAgentRuntimeLogs.bind(underlying);
      return {
        ...underlying,
        async readAgentRuntimeLogs(binding, request) {
          assert.ok(request.sinceSeconds !== undefined);
          calls += 1;
          if (calls === 1) {
            underlying.state.lines = wireContainerRows(
              iso(Date.now() - request.sinceSeconds * 1000 + 500),
            );
          }
          const chunk = await read(binding, request);
          // Equivalent backend processing time, without changing the reader.
          const floor = Date.now() + (calls === 1 ? 0 : 1800) - request.sinceSeconds * 1000;
          return {
            ...chunk,
            lines: chunk.lines.filter(({ time }) => time !== null && Date.parse(time) >= floor),
          };
        },
      };
    },
  });
  const first = await cutPage(route, { tailLines: 200, sinceSeconds: 60 });
  const next = await readPage(route, { tailLines: 200, cursor: first.data.cursor });
  assert.deepEqual([...rowIds(first.data), ...rowIds(next.data)], range(60));
});

async function filteredContainerLogs(
  skew: number | (() => number),
  cursorSecret = randomBytes(32).toString("hex"),
) {
  const reads: { sinceSeconds: number; count: number }[] = [];
  const route = await logsRoute({
    label: "container-relative-window",
    agentRuntimeLogs: { enabled: true, cursorSecret },
    wrap: (underlying) => {
      assert.ok(underlying.readAgentRuntimeLogs);
      const read = underlying.readAgentRuntimeLogs.bind(underlying);
      return {
        ...underlying,
        async readAgentRuntimeLogs(binding, request) {
          const chunk = await read(binding, request);
          if (request.sinceSeconds === undefined) {
            return chunk;
          }
          const offset = typeof skew === "number" ? skew : skew();
          const floor = Date.now() - offset - request.sinceSeconds * 1000;
          const lines = chunk.lines.filter(
            ({ time }) => time === null || Date.parse(time) >= floor,
          );
          reads.push({ sinceSeconds: request.sinceSeconds, count: lines.length });
          return { ...chunk, lines };
        },
      };
    },
  });
  return { ...route, reads };
}

test("container follow separates the checkpoint read floor from the delivery bound", async () => {
  for (const bounded of [false, true]) {
    const route = await filteredContainerLogs(0);
    const now = Date.now();
    const earlier = iso(now - 4500);
    route.state.lines = [
      { time: earlier, raw: "row=0; history" },
      { time: iso(now - 1000), raw: "row=1; start" },
    ];
    const first = await readPage(route, bounded ? { sinceSeconds: 3 } : {});
    assert.deepEqual(rowIds(first.data), bounded ? [1] : [0, 1]);
    route.state.lines.push({ time: iso(now - 2000), raw: "row=2; step" });
    const step = await readPage(route, { cursor: first.data.cursor });
    assert.deepEqual(rowIds(step.data), [2]);

    // The wider reread includes both the old prefix and an append at the same
    // earlier time. Only an explicit query bound should exclude the append.
    route.state.lines.push({ time: earlier, raw: "row=3; appended" });
    const next = await readPage(route, { cursor: step.data.cursor });
    assert.deepEqual(rowIds(next.data), bounded ? [] : [3]);
    assert.equal(gapCount(next.data, "window_exceeded"), 0);
    const replay = await readPage(route, { cursor: next.data.cursor });
    assert.deepEqual(replay.data.records, []);
    assert.deepEqual(
      route.reads.slice(-3).map(({ count }) => count),
      [2, 4, 4],
    );
  }
});

test("a delayed container poll keeps its position when recent history returns", async (t) => {
  freezeClock(t);
  for (const { repeated, extra, tailLines } of [
    { repeated: false, extra: false, tailLines: 3 },
    { repeated: true, extra: true, tailLines: 5 },
    { repeated: false, extra: false, tailLines: 200 },
    { repeated: true, extra: false, tailLines: 200 },
    { repeated: false, extra: true, tailLines: 200 },
    { repeated: true, extra: true, tailLines: 200 },
  ]) {
    // Kubelet evaluates sinceSeconds 200 ms after OCC issued the request.
    const route = await filteredContainerLogs(-200);
    const now = Date.now();
    const row = (id: number, age: number) => ({
      time: iso(now - age),
      raw: `row=${id}; event`,
    });
    // The restored prefix can itself start earlier than the last delivery.
    route.state.lines = [row(0, 3900), ...(extra ? [row(5, 3500)] : []), row(1, 1200)];
    const first = await readPage(route, { sinceSeconds: 60, tailLines });
    assert.deepEqual(rowIds(first.data), extra ? [0, 5, 1] : [0, 1]);
    t.mock.timers.tick(50);
    route.state.lines.push(row(2, 2000));
    if (repeated) {
      route.state.lines.push(row(4, 2000));
    }
    const step = await readPage(route, { cursor: first.data.cursor, tailLines });
    assert.deepEqual(rowIds(step.data), repeated ? [2, 4] : [2]);
    const seen = 2 + Number(repeated) + Number(extra);
    assert.deepEqual(route.reads[1], { sinceSeconds: 4, count: seen });
    const wide = await readPage(route, { cursor: step.data.cursor, tailLines });
    assert.equal(route.reads[2]?.count, seen + 1);
    assert.deepEqual(wide.data.records, []);

    // A new append can be older than the matched prefix.
    route.state.lines.push(row(3, extra ? 5000 : 3800));
    const next = await readPage(route, { cursor: wide.data.cursor, tailLines });
    assert.deepEqual(rowIds(next.data), [3]);
    assert.equal(gapCount(next.data, "window_exceeded"), 0);
    const same = await readPage(route, { cursor: next.data.cursor, tailLines });
    assert.deepEqual(same.data.records, []);
  }
});

test("a delayed container poll cannot hide a newer row before a repeated prefix", async (t) => {
  freezeClock(t);
  const route = await filteredContainerLogs(-200);
  const now = Date.now();
  const head = { time: iso(now - 1200), raw: "row=1; head" };
  const step = { time: iso(now - 2000), raw: "row=2; step" };
  route.state.lines = [head];
  const first = await readPage(route, { sinceSeconds: 60, tailLines: 4 });
  t.mock.timers.tick(50);
  route.state.lines.push(step);
  const second = await readPage(route, { cursor: first.data.cursor, tailLines: 4 });
  assert.deepEqual(rowIds(second.data), [2]);
  // A full replacement tail can look short after timestamp filtering.
  route.state.lines = [
    { time: iso(now - 70000), raw: "row=0; outside" },
    { time: iso(now - 1700), raw: "row=3; new" },
    head,
    step,
  ];
  const rolled = await readPage(route, { cursor: second.data.cursor, tailLines: 4 });
  assert.ok(rowIds(rolled.data).includes(3));
  assert.equal(gapCount(rolled.data, "window_exceeded"), 1);
});

test("a delayed container poll retains progress for a cursor without the optional time", async (t) => {
  freezeClock(t);
  const cursorSecret = randomBytes(32).toString("hex");
  const route = await filteredContainerLogs(-200, cursorSecret);
  const now = Date.now();
  const row = (id: number, age: number) => ({
    time: iso(now - age),
    raw: `row=${id}; event`,
  });
  route.state.lines = [row(0, 3900), row(1, 1200)];
  const first = await readPage(route, { sinceSeconds: 60 });
  t.mock.timers.tick(50);
  route.state.lines.push(row(2, 2000));
  const step = await readPage(route, { cursor: first.data.cursor });
  assert.deepEqual(rowIds(step.data), [2]);
  const payload = cursorPayload(step.data.cursor);
  assert.ok(typeof payload === "object" && payload !== null && "mt" in payload);
  const { mt, ...previous } = payload;
  assert.equal(mt, iso(now - 2000));
  const encoded = Buffer.from(JSON.stringify(previous)).toString("base64url");
  const mac = createHmac("sha256", cursorSecret)
    .update("occ-runtime-logs-cursor\0v2\0")
    .update(encoded)
    .digest("base64url");
  route.state.lines.push(row(3, 3800));
  const wide = await readPage(route, { cursor: `v2.${encoded}.${mac}` });
  assert.deepEqual(rowIds(wide.data), [3]);
  assert.equal(gapCount(wide.data, "window_exceeded"), 0);
  const same = await readPage(route, { cursor: wide.data.cursor });
  assert.deepEqual(same.data.records, []);
});

test("a delayed container poll preserves appends after a competing tail roll", async (t) => {
  freezeClock(t);
  const route = await filteredContainerLogs(-200);
  const now = Date.now();
  const row = (id: number, age: number) => ({
    time: iso(now - age),
    raw: `row=${id}; event`,
  });
  const a = row(1, 1200);
  const b = row(2, 2000);
  const d = row(3, 3200);
  const f = row(4, 3100);
  route.state.lines = [a];
  const first = await readPage(route, { sinceSeconds: 60, tailLines: 8 });
  t.mock.timers.tick(50);
  route.state.lines.push(b);
  const step = await readPage(route, { cursor: first.data.cursor, tailLines: 8 });
  route.state.lines.push(d, f);
  const next = await readPage(route, { cursor: step.data.cursor, tailLines: 8 });
  assert.deepEqual(rowIds(next.data), [3, 4]);

  // The apparent history before the repeated block includes a new event.
  route.state.lines = [row(0, 70000), d, f, row(5, 2800), a, b, d, f];
  const roll = await readPage(route, { cursor: next.data.cursor, tailLines: 8 });
  assert.deepEqual(rowIds(roll.data), [5, 1, 2, 3, 4]);
  assert.equal(gapCount(roll.data, "window_exceeded"), 1);
  const quiet = await readPage(route, { cursor: roll.data.cursor, tailLines: 8 });
  assert.deepEqual(quiet.data.records, []);
});

test("a delayed container poll retains a new row after a single-row roll", async (t) => {
  freezeClock(t);
  for (const tailLines of [5, 6]) {
    let delay = 200;
    const route = await filteredContainerLogs(() => -delay);
    const now = Date.now();
    const row = (id: number, age: number) => ({
      time: iso(now - age),
      raw: `row=${id}; event`,
    });
    const h = row(1, 1200);
    const b = row(2, 2000);
    const d = row(3, 3800);
    route.state.lines = [row(0, 3900), h];
    const first = await readPage(route, { sinceSeconds: 60, tailLines });
    t.mock.timers.tick(50);
    route.state.lines.push(b);
    const step = await readPage(route, { cursor: first.data.cursor, tailLines });
    const wide = await readPage(route, { cursor: step.data.cursor, tailLines });
    assert.deepEqual(wide.data.records, []);
    if (tailLines === 6) {
      // The 63-second read temporarily excludes a backdated write inside
      // the original minute. The next poll returns it just before D.
      delay = 3200;
      route.state.lines.push(row(5, 59900));
    }
    route.state.lines.push(d);
    const next = await readPage(route, { cursor: wide.data.cursor, tailLines });
    assert.deepEqual(rowIds(next.data), [3]);

    delay = 200;
    // The first D survives before Y. The second H B D is a new copy.
    route.state.lines.push(row(4, 3600), h, b, d);
    const roll = await readPage(route, { cursor: next.data.cursor, tailLines });
    assert.deepEqual(rowIds(roll.data), tailLines === 5 ? [3, 4, 1, 2, 3] : [5, 3, 4, 1, 2, 3]);
    assert.equal(gapCount(roll.data, "window_exceeded"), 1);
    const quiet = await readPage(route, { cursor: roll.data.cursor, tailLines });
    assert.deepEqual(quiet.data.records, []);
  }
});

test("a delayed container poll preserves a hidden append before a full prefix", async (t) => {
  freezeClock(t);
  for (const age of [1000, 1200, 1300]) {
    let delay = 0;
    const route = await filteredContainerLogs(() => -delay);
    const now = Date.now();
    const row = (id: number, age: number) => ({
      time: iso(now - age),
      raw: `row=${id}; event`,
    });
    route.state.lines = [row(0, 1200)];
    const first = await readPage(route, { sinceSeconds: 60, tailLines: 3 });
    t.mock.timers.tick(50);
    route.state.lines.push(row(1, age), row(2, 200), row(3, 500));
    delay = 3200;
    const step = await readPage(route, { cursor: first.data.cursor, tailLines: 3 });
    assert.deepEqual(route.reads[1], { sinceSeconds: 4, count: 2 });
    assert.deepEqual(rowIds(step.data), [2, 3]);
    delay = 0;
    const wide = await readPage(route, { cursor: step.data.cursor, tailLines: 3 });
    assert.deepEqual(rowIds(wide.data), [1, 2, 3]);
    assert.equal(gapCount(wide.data, "window_exceeded"), 1);
    const quiet = await readPage(route, { cursor: wide.data.cursor, tailLines: 3 });
    assert.deepEqual(quiet.data.records, []);
  }
});

for (const scenario of ["pagination", "untimed row"]) {
  test(`container Follow keeps a verified delivery across ${scenario}`, async (t) => {
    freezeClock(t);
    const route = await filteredContainerLogs(0);
    const now = Date.now();
    const row = (id: number, age: number, padding = "") => ({
      time: iso(now - age),
      raw: `row=${id}; event${padding}`,
    });
    route.state.lines = [row(0, 5000), row(1, 1200)];
    const first = await readPage(route, { sinceSeconds: 60 });
    route.state.lines.push(row(2, 2000));
    if (scenario === "untimed row") {
      route.state.lines.push({ time: null, raw: "row=3; untimed" });
    }
    const step = await readPage(route, { cursor: first.data.cursor });
    assert.deepEqual(rowIds(step.data), scenario === "pagination" ? [2] : [2, 3]);
    let cursor = step.data.cursor;
    if (scenario === "pagination") {
      const ids = range(140).map((i) => i + 3);
      route.state.lines.push(...ids.map((id) => row(id, 3000 + id, '"'.repeat(3000))));
      const page = await readPage(route, { cursor });
      assert.ok(page.data.truncated);
      const rest = await readPage(route, { cursor: page.data.cursor });
      assert.deepEqual([...rowIds(page.data), ...rowIds(rest.data)], ids);
      cursor = rest.data.cursor;
    }
    const quiet = await readPage(route, { cursor });
    assert.equal(gapCount(quiet.data, "window_exceeded"), 0);
    assert.deepEqual(rowIds(quiet.data), []);
  });
}

test("an unbounded Follow stays quiet when a delayed poll temporarily hides history", async (t) => {
  freezeClock(t);
  let delay = 0;
  const route = await filteredContainerLogs(() => -delay);
  const now = Date.now();
  const row = (id: number, age: number) => ({
    time: iso(now - age),
    raw: `row=${id}; event`,
  });
  route.state.lines = [row(0, 3000), row(1, 1200)];
  const first = await readPage(route, {});
  assert.deepEqual(rowIds(first.data), [0, 1]);
  route.state.lines.push(row(2, 2000));
  const step = await readPage(route, { cursor: first.data.cursor });
  assert.deepEqual(rowIds(step.data), [2]);
  delay = 3200;
  const short = await readPage(route, { cursor: step.data.cursor });
  assert.deepEqual(
    route.reads.map(({ count }) => count),
    [3, 2],
  );
  assert.deepEqual(short.data.records, []);
  delay = 0;
  const wide = await readPage(route, { cursor: short.data.cursor });
  assert.deepEqual(wide.data.records, []);
});

test("a delayed container poll reports a restored append before an unfinished response", async (t) => {
  freezeClock(t);
  for (const [witnessed, tailLines, sameTime] of [
    [false, 101, false],
    [false, 101, true],
    [false, 102, false],
    [true, 102, false],
  ] as const) {
    let delay = 0;
    const route = await filteredContainerLogs(() => -delay);
    const now = Date.now();
    const row = (id: number, age: number, padding = "") => ({
      time: iso(now - age),
      raw: `row=${id}; event${padding}`,
    });
    const older = row(1, 5000);
    const anchor = row(0, 1200);
    route.state.lines = witnessed ? [older, anchor] : [anchor];
    const first = await readPage(route, { sinceSeconds: 60, tailLines });
    assert.deepEqual(rowIds(first.data), witnessed ? [1, 0] : [0]);
    if (!witnessed) {
      route.state.lines.push(older);
    }
    const ids = range(100).map((i) => i + 2);
    const age = (id: number) => (sameTime ? (id === 2 ? 600 : 500) : 500 - id);
    route.state.lines.push(...ids.map((id) => row(id, age(id), '"'.repeat(3000))));
    delay = witnessed ? 0 : 3200;
    const step = await readPage(route, { cursor: first.data.cursor, tailLines });
    assert.deepEqual(route.reads[1], { sinceSeconds: 4, count: witnessed ? 101 : 100 });
    assert.ok(step.data.truncated);
    const delivered = rowIds(step.data);
    assert.ok(delivered.length > 0 && delivered.length < ids.length);
    assert.deepEqual(delivered, ids.slice(0, delivered.length));
    delay = 0;
    const wide = await readPage(route, { cursor: step.data.cursor, tailLines });
    // A wider tail can also restore A ahead of the late append.
    assert.equal(route.reads[2]?.count, tailLines);
    assert.equal(gapCount(wide.data, "window_exceeded"), witnessed ? 0 : 1);
    const rest = await readPage(route, { cursor: wide.data.cursor, tailLines });
    const returned = [...rowIds(wide.data), ...rowIds(rest.data)];
    if (witnessed) {
      assert.deepEqual(returned, ids.slice(delivered.length));
    } else if (tailLines === 101) {
      assert.deepEqual(returned, [1, ...ids]);
    } else {
      assert.deepEqual(returned, [0, 1, ...ids]);
    }
    let cursor = rest.data.cursor;
    if (sameTime) {
      // More same-time lines than the cursor can store as individual hashes.
      route.state.lines.push(row(102, 500));
      const next = await readPage(route, { cursor, tailLines });
      assert.deepEqual(rowIds(next.data), [102]);
      cursor = next.data.cursor;
    }
    const quiet = await readPage(route, { cursor, tailLines });
    assert.deepEqual(quiet.data.records, []);
  }
});

test("a delayed container poll flags restored rows inside an unfinished overlap", async (t) => {
  freezeClock(t);
  for (const appended of [false, true]) {
    let delay = 0;
    const route = await filteredContainerLogs(() => -delay);
    const now = Date.now();
    const row = (id: number, age: number, padding = "") => ({
      time: iso(now - age),
      raw: `row=${id}; event${padding}`,
    });
    const tailLines = 110;
    route.state.lines = [row(0, 1400)];
    const first = await readPage(route, { sinceSeconds: 60, tailLines });
    assert.deepEqual(rowIds(first.data), [0]);
    const ids = range(100).map((i) => i + 2);
    route.state.lines.push(row(1, 1300), ...ids.map((id) => row(id, 500 - id, '"'.repeat(3000))));
    delay = 3200;
    const step = await readPage(route, { cursor: first.data.cursor, tailLines });
    assert.ok(step.data.truncated);
    assert.deepEqual(route.reads[1], { sinceSeconds: 4, count: 100 });
    if (appended) {
      route.state.lines.push(row(102, 300));
    }
    delay = 0;
    const wide = await readPage(route, { cursor: step.data.cursor, tailLines });
    assert.equal(route.reads[2]?.count, appended ? 103 : 102);
    assert.equal(gapCount(wide.data, "window_exceeded"), 1);
    const rest = await readPage(route, { cursor: wide.data.cursor, tailLines });
    if (appended) {
      // Neither end aligns. Report the uncertainty and finish the unread rows.
      assert.deepEqual([...rowIds(step.data), ...rowIds(wide.data)], [...ids, 102]);
      assert.deepEqual(rest.data.records, []);
    } else {
      assert.deepEqual([...rowIds(wide.data), ...rowIds(rest.data)], [0, 1, ...ids]);
    }
    const quiet = await readPage(route, { cursor: rest.data.cursor, tailLines });
    assert.deepEqual(quiet.data.records, []);
  }
});

test("a bounded Follow keeps its overlap when older history leaves the tail", async (t) => {
  freezeClock(t);
  const route = await filteredContainerLogs(0);
  const now = Date.now();
  const row = (id: number, seconds: number) => ({
    time: iso(now - seconds * 1000),
    raw: `row=${id}; event`,
  });
  // More history than the eight stored suffixes can recover.
  route.state.lines = [...range(9).map((i) => row(i, 20 - i)), row(9, 1)];
  const first = await readPage(route, { sinceSeconds: 60 });
  assert.deepEqual(rowIds(first.data), range(10));
  route.state.lines.push(row(10, 2));
  const step = await readPage(route, { cursor: first.data.cursor });
  assert.deepEqual(rowIds(step.data), [10]);
  const wide = await readPage(route, { cursor: step.data.cursor });
  assert.deepEqual(wide.data.records, []);
  const short = await readPage(route, { cursor: wide.data.cursor, tailLines: 2 });
  assert.deepEqual(short.data.records, []);
  assert.deepEqual(
    route.reads.map(({ count }) => count),
    [10, 2, 11, 2],
  );

  // Restoring history again must not hide a new row older than the overlap.
  route.state.lines.push(row(11, 30));
  const restored = await readPage(route, { cursor: short.data.cursor });
  assert.deepEqual(rowIds(restored.data), [11]);
  assert.equal(gapCount(restored.data, "window_exceeded"), 0);
  const same = await readPage(route, { cursor: restored.data.cursor });
  assert.deepEqual(same.data.records, []);
});

test("container ordered follow rereads only the overlap after an hour-long query", async () => {
  const route = await filteredContainerLogs(0);
  const now = Date.now();
  const last = now - 10_000;
  route.state.lines = range(150).map((i) => ({
    time: iso(last - (149 - i) * 10_000),
    raw: `row=${i}; ${"x".repeat(2048)}`,
  }));
  const first = await readPage(route, { sinceSeconds: 3600 });
  assert.deepEqual(rowIds(first.data), range(150));
  const quiet = await readPage(route, { cursor: first.data.cursor });
  assert.deepEqual(quiet.data.records, []);
  assert.ok(route.reads[1]!.sinceSeconds <= Math.ceil((Date.now() - last) / 1000) + 2);

  // The previous 150 rows age out of the overlap once the new row is delivered.
  const appended = Date.now();
  route.state.lines.push({ time: iso(appended), raw: "row=150; new" });
  const next = await readPage(route, { cursor: quiet.data.cursor });
  assert.deepEqual(rowIds(next.data), [150]);
  const unchanged = await readPage(route, { cursor: next.data.cursor });
  assert.deepEqual(unchanged.data.records, []);
  assert.equal(route.reads[0]!.sinceSeconds, 3600);
  assert.ok(route.reads[3]!.sinceSeconds <= Math.ceil((Date.now() - appended) / 1000) + 2);
  assert.deepEqual(
    route.reads.map(({ count }) => count),
    [150, 1, 2, 1],
  );

  // A visible step restores the interval. Its older history precedes the
  // signed overlap and must not replay when the next append arrives.
  route.state.lines.push({ time: iso(appended - 1000), raw: "row=151; step" });
  const step = await readPage(route, { cursor: unchanged.data.cursor });
  assert.deepEqual(rowIds(step.data), [151]);
  route.state.lines.push({ time: iso(appended - 8000), raw: "row=152; earlier" });
  const wider = await readPage(route, { cursor: step.data.cursor });
  assert.deepEqual(rowIds(wider.data), [152]);
  assert.equal(gapCount(wider.data, "window_exceeded"), 0);
});

test("container checkpoint windows remain stable when relative seconds round outward", async (t) => {
  freezeClock(t);
  for (const skew of [0, 2000]) {
    const route = await filteredContainerLogs(skew);
    const now = Date.now();
    const rows = wireContainerRows(iso(now - (skew === 0 ? 1000 : 11000)));
    route.state.lines = [
      { time: iso(now - skew - 10050), raw: gatewayJson("older than original window") },
      ...rows.slice(0, 4),
      { time: iso(now - skew - 10050), raw: gatewayJson("clock stepped back") },
      ...rows.slice(4),
      { time: iso(now - skew - 10050), raw: gatewayJson("row=60; historical suffix") },
    ];
    const first = await cutPage(route, { tailLines: 64, sinceSeconds: 10 });
    // A fraction of a second passes, so the resumed relative window rounds outward.
    t.mock.timers.tick(400);
    const rest = await readPage(route, { tailLines: 64, cursor: first.data.cursor });
    assert.equal(rest.data.truncated, false);
    assert.deepEqual([...rowIds(first.data), ...rowIds(rest.data)], range(60));
    assert.equal(gapCount(rest.data, "window_exceeded"), 0);
    const stable = await readPage(route, { tailLines: 64, cursor: rest.data.cursor });
    assert.deepEqual(rowIds(stable.data), []);
    route.state.lines = [
      { time: iso(now - 100), raw: "row=0; current" },
      { time: iso(now - skew - 1100), raw: "row=1; historical" },
    ];
    const short = await readPage(route, { sinceSeconds: 1 });
    assert.deepEqual(rowIds(short.data), [0]);
    const same = await readPage(route, { cursor: short.data.cursor });
    assert.deepEqual(rowIds(same.data), []);

    // A step inside the moving overlap restores the requested minute.
    const end = Date.now();
    route.state.lines = [{ time: iso(end - 1000), raw: "row=0; start" }];
    const minute = await readPage(route, { sinceSeconds: 60 });
    assert.deepEqual(rowIds(minute.data), [0]);
    route.state.lines.push({ time: iso(end - 2000), raw: "row=1; step" });
    const stepped = await readPage(route, { cursor: minute.data.cursor });
    assert.deepEqual(rowIds(stepped.data), [1]);
    route.state.lines.push(
      { time: iso(end - 4000), raw: "row=2; earlier" },
      { time: iso(end - 59_500), raw: "row=3; inside" },
      { time: iso(end - skew - 60_050), raw: "row=4; historical" },
    );
    const followed = await readPage(route, { cursor: stepped.data.cursor });
    assert.deepEqual(rowIds(followed.data), [2, 3]);
    const stableMinute = await readPage(route, { cursor: followed.data.cursor });
    assert.deepEqual(stableMinute.data.records, []);
    assert.deepEqual(
      route.reads.slice(-4).map(({ sinceSeconds }) => sinceSeconds),
      [60, 3, 62, 62],
    );
  }
});

test("container time filtering keeps fetched withholding at the original row", async () => {
  const reader = pollReader();
  const now = Date.parse("2026-09-30T12:10:00Z");
  const anchor = { time: iso(now - 200), raw: "row=0; start" };
  await reader.poll([anchor], { query: { sinceSeconds: 1 } });
  // The wider Driver overlap includes the array boundaries, not just its contents.
  const older = iso(now - 1200);
  const item = { time: iso(now - 500), raw: "  true," };
  const ready = { time: iso(now - 400), raw: "row=1; ready" };
  const page = await reader.poll([
    anchor,
    { time: older, raw: "[" },
    item,
    { time: older, raw: "]" },
    ready,
  ]);
  assert.ok(!messages(page).some((message) => message.trim() === "true,"));
  assert.equal(page.withheld, 1);
  assert.deepEqual(rowIds(page), [1]);
  // Rows outside the query must not become part of the signed prefix.
  assert.deepEqual((await reader.poll([anchor, item, ready])).records, []);
});

test("container time filtering keeps fetched masks without advancing their boundary", async () => {
  const reader = pollReader();
  const now = Date.parse("2026-09-30T12:10:00Z");
  const anchor = { time: iso(now - 700), raw: "row=0; start" };
  await reader.poll([anchor], { query: { sinceSeconds: 1 } });
  const older = iso(now - 1200);
  const tail = { time: iso(now - 300), raw: syntheticPemTail };
  const page = await reader.poll([
    { time: older, raw: "earlier diagnostic" },
    anchor,
    tail,
    { time: older, raw: pemEnd },
  ]);
  assertTailMasked(page);
  assert.equal(lineRecords(page).length, 1);
  assert.equal(reader.position.lastTime, tail.time);
  assert.equal(reader.position.pemOpen, undefined);
});

test("container wire-prefix builds retain fetched masking evidence without advancing PEM state", async () => {
  const route = await logsRoute({ label: "container-mask-evidence" });
  const start = Date.now() - 1000;
  route.state.lines = [
    ...wireContainerRows(null, 50),
    ...Array.from({ length: 300 }, () => ({ time: null, raw: "QUJD" })),
    { time: null, raw: pemEnd },
  ].map((line, index) => ({ ...line, time: iso(start + index) }));
  const first = await cutPage(route, { tailLines: 1000 });
  assert.ok(!messages(first.data).includes("QUJD"));
  const payload = cursorPayload(first.data.cursor);
  assert.ok(typeof payload === "object" && payload !== null);
  assert.equal("po" in payload, false, "an undelivered END must not advance persistent PEM state");
  const rest = await readPage(route, { tailLines: 1000, cursor: first.data.cursor });
  assert.ok(!messages(rest.data).includes("QUJD"));
});

test("container wire continuation retains fetched JSON withholding decisions", async () => {
  const route = await logsRoute({ label: "container-json-evidence" });
  const start = Date.now() - 1000;
  const rows = [
    ...range(42).map((index) => ({
      raw: gatewayJson(`row=${index}; diagnostic ${" ".repeat(500)}${'"a" '.repeat(2100)}`),
      time: null,
    })),
    { raw: "[", time: null },
    ...Array.from({ length: 15 }, () => [
      { raw: "1".repeat(32769) + ",", time: null },
      { raw: "  true,", time: null },
    ]).flat(),
    { raw: "]", time: null },
  ];
  const timedRows = rows.map((line, index) => ({ ...line, time: iso(start + index) }));
  route.state.lines = timedRows;
  assert.ok(
    timedRows.reduce(
      (bytes, line) => bytes + Buffer.byteLength(line.raw) + Buffer.byteLength(line.time) + 2,
      0,
    ) <=
      1024 * 1024,
    "the whole fetched fixture respects the Driver read bound",
  );
  let cut = false;
  await drain(route, {
    tailLines: 1000,
    onPage(response) {
      assert.ok(!messages(response.data).some((message) => message.trim() === "true,"));
      cut ||= response.data.truncated;
    },
  });
  assert.equal(cut, true);
});

registerContainerCheckpointRecoveryCases();
