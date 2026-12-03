import { spawn, type SpawnOptions } from "node:child_process";
import { availableParallelism } from "node:os";

// Waits for every operation before test fixture cleanup, then rethrows the first
// rejection in input order.
export async function settled<T>(promises: Iterable<T>): Promise<Awaited<T>[]> {
  const results = await Promise.allSettled(promises);
  return results.map((result) => {
    if (result.status === "rejected") {
      throw result.reason;
    }
    return result.value;
  });
}

export const eachSettled = <T, Result>(
  items: readonly T[],
  each: (item: T, index: number) => Result,
): Promise<Awaited<Result>[]> => settled(items.map(each));

// Runs at most `size` tasks at once (by default about one per CPU); a finished task hands
// its slot to the oldest waiter. Returns `limit(task)`, which resolves as `task()` does.
export function concurrencyLimit(size = Math.max(2, availableParallelism())) {
  let free = size;
  const waiting: Array<() => void> = [];
  return async <T>(task: () => T | PromiseLike<T>): Promise<Awaited<T>> => {
    if (free > 0) {
      free -= 1;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        free += 1;
      }
    }
  };
}

type CaptureChildOptions = Omit<SpawnOptions, "stdio"> & {
  input?: string | Uint8Array | undefined;
  expectedStderr?: string | undefined;
};
export type CaptureChildTextOptions = CaptureChildOptions & {
  encoding?: BufferEncoding | undefined;
};
type CaptureChildBufferOptions = CaptureChildOptions & { encoding: null };
type CaptureChildAnyOptions = CaptureChildOptions & {
  encoding?: BufferEncoding | null | undefined;
};
export type CaptureChildTiming = {
  firstStderrMs: number | null;
  expectedPrefixMs: number | null;
  exactStderr: boolean;
  parentSentSignal: boolean;
  exitMs: number | null;
  exitToCloseMs: number | null;
};
export type CaptureChildResult<Output> = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: Output;
  stderr: Output;
  timing?: CaptureChildTiming;
};

// Spawns `program` with piped output and resolves on close with
// { status, signal, stdout, stderr }; `encoding: null` keeps the output as Buffers.
// `input`, when given, is written to its standard input (otherwise it has none).
// With expectedStderr (a UTF-8 string), also times receipt of its complete byte prefix and
// records whether the final stream matches it. All clocks measure parent event delivery.
// Rejects only when the process cannot start.
export function captureChild(
  program: string,
  args: readonly string[],
  options?: CaptureChildTextOptions,
): Promise<CaptureChildResult<string>>;
export function captureChild(
  program: string,
  args: readonly string[],
  options: CaptureChildBufferOptions,
): Promise<CaptureChildResult<Buffer>>;
export function captureChild(
  program: string,
  args: readonly string[],
  options: CaptureChildAnyOptions,
): Promise<CaptureChildResult<string | Buffer>>;
export function captureChild(
  program: string,
  args: readonly string[],
  { encoding = "utf8", input, expectedStderr, ...options }: CaptureChildAnyOptions = {},
): Promise<CaptureChildResult<string | Buffer>> {
  return new Promise((resolve, reject) => {
    const expected = typeof expectedStderr === "string" ? Buffer.from(expectedStderr) : null;
    const started = performance.now();
    const child = spawn(program, args, {
      ...options,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (input !== undefined) {
      // A child that exits before reading all of it closes the pipe; its status reports why.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    let timing: Pick<CaptureChildTiming, "firstStderrMs" | "expectedPrefixMs"> | undefined;
    let exited: number | undefined;
    if (expected) {
      const observed: Pick<CaptureChildTiming, "firstStderrMs" | "expectedPrefixMs"> = {
        firstStderrMs: null,
        expectedPrefixMs: null,
      };
      timing = observed;
      let received = 0;
      child.stderr?.on("data", (chunk: Buffer) => {
        const elapsed = Math.round(performance.now() - started);
        observed.firstStderrMs ??= elapsed;
        if (received < expected.length) {
          received += chunk.length;
          if (
            received >= expected.length &&
            Buffer.concat(stderr, expected.length).equals(expected)
          ) {
            observed.expectedPrefixMs = elapsed;
          }
        }
      });
      child.once("exit", () => {
        exited = performance.now();
      });
    }
    child.on("close", (status: number | null, signal: NodeJS.Signals | null) => {
      const text = (buffer: Buffer) => (encoding === null ? buffer : buffer.toString(encoding));
      const stderrBytes = Buffer.concat(stderr);
      const result: CaptureChildResult<string | Buffer> = {
        status,
        signal,
        stdout: text(Buffer.concat(stdout)),
        stderr: text(stderrBytes),
      };
      if (timing && expected) {
        result.timing = {
          ...timing,
          exactStderr: stderrBytes.equals(expected),
          parentSentSignal: child.killed,
          exitMs: exited === undefined ? null : Math.round(exited - started),
          exitToCloseMs: exited === undefined ? null : Math.round(performance.now() - exited),
        };
      }
      resolve(result);
    });
  });
}
