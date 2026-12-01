import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  createWorkerHealthTracker,
  startWorkerHealthListener,
  workerHealthConfiguration,
} from "../../apps/controller/src/worker/health-listener.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const execute = promisify(execFile);
const repository = fileURLToPath(new URL("../../", import.meta.url));

async function runProbe(environment: NodeJS.ProcessEnv, readiness?: "ready"): Promise<void> {
  const { stdout, stderr } = await execute(
    process.execPath,
    ["scripts/production-healthcheck.ts", "worker", ...(readiness === "ready" ? ["ready"] : [])],
    { cwd: repository, env: environment, encoding: "utf8" },
  );
  assert.equal(stdout, "");
  assert.equal(stderr, "");
}

function reportsProbeError(error: unknown, message: RegExp): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === 1 &&
    "stdout" in error &&
    error.stdout === "" &&
    "stderr" in error &&
    typeof error.stderr === "string" &&
    message.test(error.stderr)
  );
}

test("production worker readiness rejects a stale health marker that still satisfies liveness", async (t) => {
  const directory = await temporaryDirectory(t, "occ-worker-health-");
  const marker = join(directory, "ready");
  await writeFile(marker, "ready\n", { encoding: "utf8", mode: 0o600 });
  const stale = new Date(Date.now() - 60_000);
  await utimes(marker, stale, stale);
  const environment: NodeJS.ProcessEnv = { ...process.env, OCC_WORKER_READINESS_PATH: marker };
  delete environment.OCC_WORKER_LIVENESS_PATH;

  // An existing marker proves the process initialized, not that queue health is still current.
  await runProbe(environment);
  await assert.rejects(runProbe(environment, "ready"), (error: unknown) =>
    reportsProbeError(error, /recent healthy database observation/),
  );
});

test("production worker liveness fails once the run loop stops reporting progress", async (t) => {
  const directory = await temporaryDirectory(t, "occ-worker-health-");
  const ready = join(directory, "ready");
  const alive = join(directory, "alive");
  await writeFile(ready, "ready\n", { encoding: "utf8", mode: 0o600 });
  await writeFile(alive, "alive\n", { encoding: "utf8", mode: 0o600 });
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    OCC_WORKER_READINESS_PATH: ready,
    OCC_WORKER_LIVENESS_PATH: alive,
  };
  const live = () => runProbe(environment);

  await runProbe(environment, "ready");
  await live();
  // A loop waiting out a database outage keeps moving, so a stale or missing readiness
  // marker (a worker started during the outage never writes one) must not restart it.
  const outage = new Date(Date.now() - 600_000);
  await utimes(ready, outage, outage);
  await live();
  await rm(ready);
  await assert.rejects(runProbe(environment, "ready"), (error: unknown) =>
    reportsProbeError(error, /^ENOENT:.*stat .*\n$/),
  );
  await live();
  // A loop stuck on one await (a query on a silent connection) stops reporting progress.
  await utimes(alive, outage, outage);
  await assert.rejects(live(), (error: unknown) =>
    reportsProbeError(error, /run loop has not made progress/),
  );
});

for (const mode of ["readiness", "liveness", "legacy liveness"]) {
  test(`production worker ${mode} refuses a directory in place of its health marker`, async (t) => {
    const directory = await temporaryDirectory(t, "occ-worker-health-");
    const marker = join(directory, "marker");
    await mkdir(marker);
    const environment: NodeJS.ProcessEnv = { ...process.env, OCC_WORKER_READINESS_PATH: marker };
    delete environment.OCC_WORKER_LIVENESS_PATH;
    if (mode === "liveness") {
      environment.OCC_WORKER_LIVENESS_PATH = marker;
    }
    const probe = () => runProbe(environment, mode === "readiness" ? "ready" : undefined);

    // No worker observation exists: a freshly mounted or replaced directory is not a marker.
    await assert.rejects(probe(), (error: unknown) =>
      reportsProbeError(error, /marker must be a regular file/),
    );
    await rm(marker, { recursive: true });
    await writeFile(marker, "healthy\n", { mode: 0o600 });
    await probe();
  });
}

test("workerHealthConfiguration enforces explicit IP and mode bind boundaries", () => {
  assert.equal(workerHealthConfiguration({}, "production"), undefined);
  assert.throws(
    () => workerHealthConfiguration({ OCC_WORKER_HEALTH_HOST: "10.0.0.5" }, "production"),
    /must be set together/,
  );
  assert.throws(
    () => workerHealthConfiguration({ OCC_WORKER_HEALTH_PORT: "8081" }, "production"),
    /must be set together/,
  );
  assert.throws(
    () =>
      workerHealthConfiguration(
        { OCC_WORKER_HEALTH_HOST: "10.0.0.5", OCC_WORKER_HEALTH_PORT: "9464" },
        "production",
        9464,
      ),
    /OCC_WORKER_HEALTH_PORT must be a distinct valid TCP port/,
  );
  assert.throws(
    () =>
      workerHealthConfiguration(
        { OCC_WORKER_HEALTH_HOST: "localhost", OCC_WORKER_HEALTH_PORT: "8081" },
        "development",
      ),
    /OCC_WORKER_HEALTH_HOST must be an explicit IP address/,
  );
  assert.throws(
    () =>
      workerHealthConfiguration(
        { OCC_WORKER_HEALTH_HOST: "10.0.0.5", OCC_WORKER_HEALTH_PORT: "8081" },
        "development",
      ),
    /Development worker health listener requires loopback/,
  );
  for (const host of ["0.0.0.0", "::", "::1", "127.0.0.1", "::ffff:10.0.0.5"]) {
    assert.throws(
      () =>
        workerHealthConfiguration(
          { OCC_WORKER_HEALTH_HOST: host, OCC_WORKER_HEALTH_PORT: "8081" },
          "production",
        ),
      /Production worker health listener requires an explicit Pod interface address/,
    );
  }
  assert.deepEqual(
    workerHealthConfiguration(
      { OCC_WORKER_HEALTH_HOST: "10.42.0.19", OCC_WORKER_HEALTH_PORT: "8081" },
      "production",
      9464,
    ),
    { host: "10.42.0.19", port: 8081 },
  );
  assert.deepEqual(
    workerHealthConfiguration(
      { OCC_WORKER_HEALTH_HOST: "127.0.0.1", OCC_WORKER_HEALTH_PORT: "8081" },
      "development",
    ),
    { host: "127.0.0.1", port: 8081 },
  );
});

test("worker HTTP health listener preserves readiness and liveness freshness semantics", async (t) => {
  let now = 0;
  const tracker = createWorkerHealthTracker(
    { pollIntervalMs: 250, leaseDurationMs: 5_000, databaseTimeoutMs: 60_000 },
    () => now,
  );
  assert.equal(tracker.readinessMaxAgeMs, 15_000);
  assert.equal(tracker.livenessMaxAgeMs, 120_000);
  const listener = await startWorkerHealthListener(tracker, { host: "127.0.0.1", port: 0 });
  t.after(() => listener.close());

  const get = async (path: string, method = "GET") => {
    const response = await fetch(`${listener.url}${path}`, { method });
    const text = await response.text();
    return {
      status: response.status,
      cacheControl: response.headers.get("cache-control"),
      allow: response.headers.get("allow"),
      body: text ? JSON.parse(text) : undefined,
    };
  };

  // Before loop progress or healthy observation, both probes refuse traffic.
  assert.deepEqual(await get("/healthz"), {
    status: 503,
    cacheControl: "no-store",
    allow: null,
    body: { status: "unhealthy" },
  });
  assert.deepEqual(await get("/readyz"), {
    status: 503,
    cacheControl: "no-store",
    allow: null,
    body: { status: "not_ready" },
  });

  // Loop progress satisfies liveness while readiness waits for a healthy queue observation.
  tracker.recordProgress();
  assert.equal((await get("/healthz")).status, 200);
  assert.equal((await get("/readyz")).status, 503);

  tracker.recordHealthy();
  assert.deepEqual(await get("/readyz"), {
    status: 200,
    cacheControl: "no-store",
    allow: null,
    body: { status: "ready" },
  });

  // Database outage: loop keeps progressing, so liveness stays 200 while readiness expires.
  now = 20_000;
  tracker.recordProgress();
  assert.equal((await get("/healthz")).status, 200);
  assert.equal((await get("/readyz")).status, 503);

  // Wedged loop: once progress exceeds livenessMaxAgeMs, /healthz returns 503.
  now = 150_000;
  assert.equal((await get("/healthz")).status, 503);
  assert.equal((await get("/readyz")).status, 503);

  // Recovery restores both; markStopping immediately fails both during graceful shutdown.
  tracker.recordProgress();
  tracker.recordHealthy();
  assert.equal((await get("/healthz")).status, 200);
  assert.equal((await get("/readyz")).status, 200);
  tracker.markStopping();
  assert.equal((await get("/healthz")).status, 503);
  assert.equal((await get("/readyz")).status, 503);

  // Unknown paths and non-GET methods are rejected cleanly without leaking internals.
  assert.equal((await get("/metrics")).status, 404);
  assert.deepEqual(await get("/readyz", "POST"), {
    status: 405,
    cacheControl: "no-store",
    allow: "GET",
    body: undefined,
  });
});

test("worker HTTP health listener names its settings when the port cannot be bound", async (t) => {
  const tracker = createWorkerHealthTracker({
    pollIntervalMs: 250,
    leaseDurationMs: 5_000,
    databaseTimeoutMs: 60_000,
  });
  const first = await startWorkerHealthListener(tracker, { host: "127.0.0.1", port: 0 });
  t.after(() => first.close());
  const port = Number(new URL(first.url).port);

  await assert.rejects(startWorkerHealthListener(tracker, { host: "127.0.0.1", port }), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /worker health listener could not bind/);
    assert.equal((error.cause as NodeJS.ErrnoException).code, "EADDRINUSE");
    return true;
  });
});
