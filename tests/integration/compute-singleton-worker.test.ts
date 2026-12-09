import assert from "node:assert/strict";
import test from "node:test";

test("before-commit Compute Drivers must expose an activation operation", async () => {
  const [{ Pool }, { createControllerWorker }, { createDevelopmentComputeDriver }] =
    await Promise.all([
      import("pg"),
      import("../../apps/controller/src/worker.ts"),
      import("../helpers/development.ts"),
    ]);
  const pool = new Pool({ connectionString: "postgresql://127.0.0.1:1/occ" });
  try {
    assert.throws(
      () =>
        createControllerWorker({
          pool,
          computeDriver: {
            ...createDevelopmentComputeDriver(),
            activationOrder: "beforeCommit",
          },
        }),
      /before-commit Compute Driver must implement activateRevision/,
    );
  } finally {
    await pool.end();
  }
});

test("Compute Driver maintenance intervals must be positive safe integers", async () => {
  const [{ Pool }, { createControllerWorker }, { createDevelopmentComputeDriver }] =
    await Promise.all([
      import("pg"),
      import("../../apps/controller/src/worker.ts"),
      import("../helpers/development.ts"),
    ]);
  const pool = new Pool({ connectionString: "postgresql://127.0.0.1:1/occ" });
  try {
    for (const maintenanceIntervalMs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(
        () =>
          createControllerWorker({
            pool,
            computeDriver: { ...createDevelopmentComputeDriver(), maintenanceIntervalMs },
          }),
        /Compute maintenance interval must be a positive safe integer/,
      );
    }
  } finally {
    await pool.end();
  }
});

test("worker timer settings must fit a Node.js timer", async () => {
  // Node fires a timer longer than 2^31-1 ms after 1 ms: the claim-lapse timer would abort every
  // claim and the poll loop would spin (finding 2303). Refuse those values at startup.
  const [
    { Pool },
    { createControllerWorker, workerDatabasePoolOptions },
    { workerEnvironmentSettings },
    { MAX_TIMER_DELAY_MS },
  ] = await Promise.all([
    import("pg"),
    import("../../apps/controller/src/worker.ts"),
    import("../../apps/controller/src/worker/timer-settings.ts"),
    import("../../packages/utils/src/index.ts"),
  ]);
  const over = MAX_TIMER_DELAY_MS + 1;
  const timers = [
    "OCC_WORKER_POLL_INTERVAL_MS",
    "OCC_WORKER_LEASE_DURATION_MS",
    "OCC_WORKER_SWEEP_HOLD_TIMEOUT_MS",
    "OCC_WORKER_DATABASE_TIMEOUT_MS",
  ] as const;
  for (const name of timers) {
    assert.throws(
      () => workerEnvironmentSettings({ [name]: String(over) }),
      new RegExp(`^Error: ${name} must be at most ${MAX_TIMER_DELAY_MS} milliseconds\\.$`),
    );
    assert.throws(
      () => workerEnvironmentSettings({ [name]: "1.5" }),
      new RegExp(`${name} must be a positive safe integer`),
    );
  }
  assert.deepEqual(
    workerEnvironmentSettings({
      ...Object.fromEntries(timers.map((name) => [name, String(MAX_TIMER_DELAY_MS)])),
      // Only compared with work age, never a timer delay: the safe-integer bound still applies.
      OCC_WORKER_CONVERGENCE_TIMEOUT_MS: String(Number.MAX_SAFE_INTEGER),
    }),
    {
      concurrency: 1,
      pollIntervalMs: MAX_TIMER_DELAY_MS,
      leaseDurationMs: MAX_TIMER_DELAY_MS,
      maxAttempts: 5,
      convergenceTimeoutMs: Number.MAX_SAFE_INTEGER,
      sweepHoldTimeoutMs: MAX_TIMER_DELAY_MS,
      databaseTimeoutMs: MAX_TIMER_DELAY_MS,
    },
  );
  assert.deepEqual(workerEnvironmentSettings({}), {
    concurrency: 1,
    pollIntervalMs: 250,
    leaseDurationMs: 5_000,
    maxAttempts: 5,
    convergenceTimeoutMs: 900_000,
    sweepHoldTimeoutMs: 1_800_000,
    databaseTimeoutMs: 60_000,
  });
  assert.throws(() => workerDatabasePoolOptions(over), /Worker database timeout must be at most/);
  // A serial worker keeps the client's pool limit; each pass above the first adds three
  // connections, the sizing rule the worker concurrency reference gives operators.
  assert.equal("max" in workerDatabasePoolOptions(1_000), false);
  assert.equal(workerDatabasePoolOptions(1_000, 4).max, 19);
  assert.equal(workerDatabasePoolOptions(1_000, 8).max, 31);
  assert.throws(
    () => workerEnvironmentSettings({ OCC_WORKER_CONCURRENCY: "9" }),
    /OCC_WORKER_CONCURRENCY must be an integer from 1 to 8\./,
  );
  const pool = new Pool({ connectionString: "postgresql://127.0.0.1:1/occ" });
  try {
    for (const [option, label] of [
      ["pollIntervalMs", "Worker poll interval"],
      ["leaseDurationMs", "Worker claim lease"],
    ] as const) {
      assert.throws(
        () => createControllerWorker({ pool, [option]: over }),
        new RegExp(`${label} must be at most ${MAX_TIMER_DELAY_MS} milliseconds`),
      );
    }
    assert.throws(
      () => createControllerWorker({ pool, mode: "production", concurrency: 2 }),
      /OCC_WORKER_CONCURRENCY above 1 is unsupported in production mode\./,
    );
    const { createDevelopmentComputeDriver } = await import("../helpers/development.ts");
    const computeDriver = createDevelopmentComputeDriver();
    const defaultCapWorker = createControllerWorker({
      pool,
      computeDriver,
      concurrency: 2,
    }) as unknown as {
      readonly sweepHoldTimeoutMs: number;
    };
    assert.equal(defaultCapWorker.sweepHoldTimeoutMs, 1_800_000);
    const customHoldWorker = createControllerWorker({
      pool,
      computeDriver,
      concurrency: 2,
      sweepHoldTimeoutMs: 2_400_000,
    }) as unknown as { readonly sweepHoldTimeoutMs: number };
    assert.equal(customHoldWorker.sweepHoldTimeoutMs, 2_400_000);
    assert.throws(
      () => createControllerWorker({ pool, computeDriver, concurrency: 9 }),
      /Worker concurrency must be an integer from 1 to 8\./,
    );
  } finally {
    await pool.end();
  }
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  let startupStderr = "";
  let startupFailed = false;
  try {
    await execFileAsync(process.execPath, ["apps/controller/src/worker.mjs"], {
      env: {
        PATH: process.env.PATH ?? "",
        NODE_ENV: "production",
        OCC_DATABASE_URL: "postgresql://127.0.0.1:1/occ",
        OCC_WORKER_CONCURRENCY: "2",
      },
    });
  } catch (error) {
    startupFailed = true;
    const failed = error as { stderr?: string; stdout?: string };
    startupStderr = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
  }
  assert.equal(startupFailed, true, "production worker must refuse OCC_WORKER_CONCURRENCY > 1");
  assert.match(startupStderr, /"code":"WORKER_CONCURRENCY_UNSUPPORTED_IN_PRODUCTION"/);
});
