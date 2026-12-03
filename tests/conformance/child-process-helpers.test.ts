import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { captureChild, concurrencyLimit, eachSettled } from "../helpers/child-processes.ts";
import { stopProcess } from "../helpers/stop-process.ts";

test("captureChild preserves binary stdin and stdout, and resolves a nonzero exit", async () => {
  const bytes = Buffer.from([0, 255, 128, 10]);
  const result = await captureChild(
    process.execPath,
    [
      "-e",
      "setTimeout(() => process.exit(1), 5000).unref(); process.stdin.pipe(process.stdout); process.exitCode = 7",
    ],
    {
      input: bytes,
      encoding: null,
    },
  );
  assert.deepEqual(result.stdout, bytes);
  assert.deepEqual(result.stderr, Buffer.alloc(0));
  assert.equal(result.status, 7);
  assert.equal(result.signal, null);
  assert.equal(Object.hasOwn(result, "timing"), false);
});

test("captureChild distinguishes complete stderr, a matching prefix, and a mismatched prefix", async () => {
  for (const [stderr, prefix, exact] of [
    ["é", true, true],
    ["é!", true, false],
    ["xé", false, false],
  ] as const) {
    const result = await captureChild(
      process.execPath,
      ["-e", "process.stderr.write(process.argv[1])", stderr],
      { expectedStderr: "é" },
    );
    assert.equal(result.status, 0);
    assert.equal(result.stderr, stderr);
    assert.ok(result.timing);
    assert.equal(typeof result.timing.firstStderrMs, "number");
    if (prefix) {
      assert.equal(typeof result.timing.expectedPrefixMs, "number");
    } else {
      assert.equal(result.timing.expectedPrefixMs, null);
    }
    assert.equal(result.timing.exactStderr, exact);
    assert.equal(result.timing.parentSentSignal, false);
  }
});

test(
  "a queued task gets the slot after rejection, and eachSettled waits for cleanup",
  { timeout: 5_000 },
  async () => {
    const limit = concurrencyLimit(1);
    const started: number[] = [];
    const release = Promise.withResolvers<void>();
    const firstError = new Error("first in input order");
    const done = eachSettled([0, 1, 2, 3], (index) => {
      if (index === 0) {
        return release.promise.then(() => {
          throw firstError;
        });
      }
      return limit(async () => {
        started.push(index);
        if (index === 1) {
          throw new Error("first to reject");
        }
        if (index === 2) {
          await release.promise;
        }
      });
    });
    let settled = false;
    const observed = done.then(
      () => {
        settled = true;
        return { ok: true } as const;
      },
      (reason: unknown) => {
        settled = true;
        return { ok: false, reason } as const;
      },
    );
    try {
      await nextTurn();
      assert.deepEqual(started, [1, 2]);
      assert.equal(settled, false, "eachSettled settled before cleanup");
    } finally {
      release.resolve();
    }
    const outcome = await observed;
    assert.equal(outcome.ok, false);
    assert.strictEqual(outcome.reason, firstError);
    assert.deepEqual(started, [1, 2, 3]);
  },
);

test(
  "stopProcess escalates for an unresponsive child and is safe to call again",
  { skip: process.platform === "win32", timeout: 10_000 },
  async (t) => {
    // Signal only this child; wait for its handler to be installed before teardown.
    const child = spawn(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(1), 5000); process.stdout.write('ready')",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const kill = child.kill.bind(child);
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    t.after(async () => {
      try {
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          kill("SIGKILL");
        }
      } finally {
        await closed;
      }
    });
    await Promise.race([
      once(child.stdout, "data"),
      once(child, "exit").then(() => assert.fail("child exited before readiness")),
    ]);
    const spy = t.mock.method(child, "kill");
    const signals = () => spy.mock.calls.map((call) => call.arguments[0]);

    const stopping = stopProcess(child, { graceMs: 50 });
    void stopping.catch(() => {}); // An immediate assertion can fail before the await.
    assert.deepEqual(signals(), ["SIGTERM"]);
    await stopping;
    assert.equal(child.signalCode, "SIGKILL");
    assert.deepEqual(signals(), ["SIGTERM", "SIGKILL"]);
    assert.ok(spy.mock.calls.every((call) => call.result === true));

    await stopProcess(child);
    assert.deepEqual(signals(), ["SIGTERM", "SIGKILL"]);
  },
);
