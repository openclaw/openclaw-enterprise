import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export type NativeProofWindow = {
  startedAtMs: number;
  startedMonotonicNs: string;
  workDeadlineMs: number;
  cleanupDeadlineMs: number;
};
export type NativeProofCompletion = { atMs: number; elapsedMs: number };
export const nativeProofDurations = { workMs: 16_500_000, cleanupMs: 300_000 } as const;
const { workMs, cleanupMs } = nativeProofDurations;

export function nativeProofWindow(
  atMs = Date.now(),
  monotonicNs = process.hrtime.bigint(),
): NativeProofWindow {
  return {
    startedAtMs: atMs,
    startedMonotonicNs: String(monotonicNs),
    workDeadlineMs: atMs + workMs,
    cleanupDeadlineMs: atMs + workMs + cleanupMs,
  };
}

export function validateNativeProofWindow(window: NativeProofWindow) {
  assert(window && typeof window === "object", "Missing native proof window");
  assert(Number.isSafeInteger(window.startedAtMs) && window.startedAtMs > 0);
  assert(/^\d{1,30}$/.test(window.startedMonotonicNs));
  assert.equal(window.workDeadlineMs, window.startedAtMs + workMs);
  assert.equal(window.cleanupDeadlineMs, window.workDeadlineMs + cleanupMs);
}

export function validateNativeProofCompletion(
  window: NativeProofWindow,
  phase: "work" | "cleanup",
  completion: NativeProofCompletion,
) {
  validateNativeProofWindow(window);
  assert(completion && typeof completion === "object", "Missing native proof completion");
  const limit = phase === "work" ? workMs : workMs + cleanupMs;
  assert(Number.isSafeInteger(completion.atMs) && completion.atMs >= window.startedAtMs);
  assert(Number.isSafeInteger(completion.elapsedMs) && completion.elapsedMs >= 0);
  assert(completion.atMs < window.startedAtMs + limit, "Late native proof wall-clock completion");
  assert(completion.elapsedMs < limit, "Late native proof monotonic completion");
}

// The absolute admission is created once. Both clocks constrain every later
// operation; a wall-clock adjustment can never replenish the monotonic budget.
export class NativeProofDeadline {
  readonly window: Readonly<NativeProofWindow>;
  readonly phase: "work" | "cleanup";
  private readonly clock: { wall: () => number; monotonic: () => bigint };
  constructor(
    window: NativeProofWindow,
    phase: "work" | "cleanup",
    clock = {
      wall: () => Date.now(),
      monotonic: () => process.hrtime.bigint(),
    },
  ) {
    validateNativeProofWindow(window);
    this.window = Object.freeze({ ...window });
    this.phase = phase;
    this.clock = clock;
  }
  checkpoint(): NativeProofCompletion {
    const atMs = this.clock.wall();
    const elapsed = this.clock.monotonic() - BigInt(this.window.startedMonotonicNs);
    assert(elapsed >= 0n, "Native proof monotonic clock moved backwards");
    const completion = { atMs, elapsedMs: Number(elapsed / 1_000_000n) };
    validateNativeProofCompletion(this.window, this.phase, completion);
    return completion;
  }
  remaining(maximum = Number.MAX_SAFE_INTEGER) {
    const observed = this.checkpoint();
    const limit = this.phase === "work" ? workMs : workMs + cleanupMs;
    const remaining = Math.min(
      maximum,
      this.window.startedAtMs + limit - observed.atMs,
      limit - observed.elapsedMs,
    );
    assert(Number.isSafeInteger(remaining) && remaining > 0, "Native proof deadline exhausted");
    return remaining;
  }
  observe<T>(operation: () => T): T {
    this.checkpoint();
    const result = operation();
    this.checkpoint();
    return result;
  }
  async wait<T>(operation: () => Promise<T>): Promise<T> {
    const remaining = this.remaining();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        operation(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Native proof deadline exhausted; custody is indeterminate")),
            remaining,
          );
        }),
      ]);
      this.checkpoint();
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}

type SettlementIo = {
  systemctl: (args: string[], timeout: number) => string;
  read: (path: string, signal: AbortSignal) => Promise<string>;
};
const settlementIo: SettlementIo = {
  systemctl: (args, timeout) =>
    execFileSync("systemctl", ["--user", ...args], {
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  read: (path, signal) => readFile(path, { encoding: "utf8", signal }),
};

export async function settleNativeProofUnit(
  unit: string,
  deadline: NativeProofDeadline,
  io: SettlementIo = settlementIo,
) {
  assert(/^openclaw-native-proof-[0-9a-f-]+\.(?:service|scope)$/.test(unit), "Invalid owned unit");
  const text = deadline.observe(() =>
    io.systemctl(
      ["show", unit, "--property=LoadState", "--property=ActiveState", "--property=ControlGroup"],
      deadline.remaining(30_000),
    ),
  );
  const fields = Object.fromEntries(
    text
      .trim()
      .split("\n")
      .map((line) => {
        const split = line.indexOf("=");
        return [line.slice(0, split), line.slice(split + 1)];
      }),
  );
  assert(
    ["not-found", "loaded"].includes(fields.LoadState ?? ""),
    "Unknown native service load state",
  );
  assert(
    ["inactive", "failed"].includes(fields.ActiveState ?? ""),
    "Native service remains active",
  );
  if (fields.ControlGroup) {
    assert(
      fields.ControlGroup.startsWith("/") && resolve(fields.ControlGroup) === fields.ControlGroup,
    );
    try {
      const events = await deadline.wait(() =>
        io.read(
          join("/sys/fs/cgroup", fields.ControlGroup, "cgroup.events"),
          AbortSignal.timeout(deadline.remaining(30_000)),
        ),
      );
      assert.match(events, /^populated 0$/m, "Native descendants remain");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }
  deadline.checkpoint();
  return fields.LoadState === "not-found" ? "collected" : fields.ActiveState!;
}

export function stopNativeProofUnit(
  unit: string,
  deadline: NativeProofDeadline,
  io: Pick<SettlementIo, "systemctl"> = settlementIo,
) {
  assert(/^openclaw-native-proof-[0-9a-f-]+\.(?:service|scope)$/.test(unit), "Invalid owned unit");
  try {
    deadline.observe(() => io.systemctl(["stop", unit], deadline.remaining(30_000)));
  } catch (error) {
    deadline.checkpoint();
    assert(
      [1, 5].includes((error as { status?: number }).status ?? -1),
      "Unknown owned-unit stop result",
    );
  }
  deadline.checkpoint();
}

export async function cleanupNativeProofUnits(
  units: string[],
  deadline: NativeProofDeadline,
  io: SettlementIo = settlementIo,
) {
  const results = [];
  for (const unit of units) {
    stopNativeProofUnit(unit, deadline, io);
    results.push({ unit, state: await settleNativeProofUnit(unit, deadline, io) });
  }
  deadline.checkpoint();
  return results;
}

// Node's recursive removal has no AbortSignal. Run that exact built-in
// operation in one held direct child; timeout kills and reaps that child.
// A partial removal remains indeterminate and is never credited as cleanup.
export function removeNativeProofPath(path: string, deadline: NativeProofDeadline) {
  deadline.observe(() =>
    execFileSync(
      process.execPath,
      ["-e", 'require("node:fs").rmSync(process.argv[1], { recursive: true, force: true })', path],
      {
        timeout: deadline.remaining(),
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 1024 * 1024,
      },
    ),
  );
}

export function readNativeProofScopes(
  deadline: NativeProofDeadline,
  io: Pick<SettlementIo, "systemctl"> = settlementIo,
) {
  return deadline.observe(() =>
    io
      .systemctl(
        ["list-units", "--all", "--no-legend", "--plain", "--no-pager", "openclaw-check-*.scope"],
        deadline.remaining(30_000),
      )
      .trim(),
  );
}
