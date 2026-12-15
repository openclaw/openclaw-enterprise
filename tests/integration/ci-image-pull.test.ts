import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, open, stat, truncate, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { isTransientPullFailure, pullImage } from "../../scripts/ci/image-pull.ts";
import {
  downloadPinnedArtifact,
  fetchPinnedBytes,
  isTransientFetchError,
} from "../../scripts/ci/routing.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const image =
  "docker.io/otel/opentelemetry-collector-contrib:0.159.0@sha256:1f2c54a30e713fac6b3ae77a1ec84010c2007e29ced8ec666214fc2f6739c1cc";
// The same digest from the Docker Hub cache, without the tag.
const seed = `mirror.gcr.io/otel/opentelemetry-collector-contrib${image.slice(image.indexOf("@"))}`;

function pullFailure(
  stderr: string,
  properties: { timedOut?: boolean; stdout?: string | Buffer; stderr?: string | Buffer } = {},
) {
  return Object.assign(new Error(`docker pull ${image} failed: ${stderr}`), {
    stderr,
    exitCode: 1,
    ...properties,
  });
}

test("image pulls retry only registry and network blips", () => {
  for (const stderr of [
    "Error response from daemon: toomanyrequests: You have reached your pull rate limit.",
    "Error response from daemon: received unexpected HTTP status: 503 Service Unavailable",
    // The reason phrase alone (an HTTP proxy refusing CONNECT with 503) still retries.
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": Service Unavailable',
    'Error response from daemon: Head "https://registry-1.docker.io/v2/otel/manifests/sha256:1f2c": 502 Bad Gateway',
    "error pulling image configuration: download failed after attempts=6: read tcp 10.1.0.4:443: read: connection reset by peer",
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp 3.94.224.37:443: i/o timeout',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)',
    "error pulling image configuration: unexpected EOF",
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io on 127.0.0.53:53: no such host',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp 3.94.224.37:443: connect: connection refused',
    'Error response from daemon: Get "https://registry-1.docker.io/v2/": EOF',
  ]) {
    assert.equal(isTransientPullFailure(pullFailure(stderr)), true, stderr);
  }
  assert.equal(isTransientPullFailure(pullFailure("", { timedOut: true })), true);

  for (const stderr of [
    "Error response from daemon: manifest for otel/opentelemetry-collector-contrib@sha256:1f2c not found: manifest unknown: manifest unknown",
    "Error response from daemon: pull access denied for example/private, repository does not exist or may require 'docker login': denied: requested access to the resource is denied",
    'Error response from daemon: Head "https://ghcr.io/v2/example/manifests/sha256:1f2c": unauthorized',
    "filesystem layer verification failed for digest sha256:1f2c54a30e713fac6b3ae77a1ec84010c2007e29ced8ec666214fc2f6739c1cc",
    'failed commit on ref "layer-sha256:1f2c": unexpected commit digest sha256:0000, expected sha256:1f2c: failed precondition',
    "invalid reference format",
    // A permanent cause wins even when the registry also answered 503.
    "received unexpected HTTP status: 503 Service Unavailable; manifest unknown",
    // Unrecognized failures fail fast.
    "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
    "x509: certificate signed by unknown authority",
    "",
  ]) {
    assert.equal(isTransientPullFailure(pullFailure(stderr)), false, stderr);
  }
  const missingBinary = Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
  assert.equal(isTransientPullFailure(missingBinary), false);
  // The image reference is in the message, never in stderr: a 5xx-looking tag
  // or digest must not make a permanent failure transient.
  assert.equal(
    isTransientPullFailure(
      Object.assign(new Error("docker pull example/app:http-503 failed: denied"), {
        stderr: "denied",
      }),
    ),
    false,
  );
});

function scriptedPull(outcomes: (Error | undefined)[]) {
  const calls: { command: string; args: string[]; options: { timeoutMs: number } }[] = [];
  const execFile = async (command: string, args: string[], options: { timeoutMs: number }) => {
    calls.push({ command, args, options });
    const outcome = outcomes[calls.length - 1];
    if (outcome instanceof Error) {
      throw outcome;
    }
    return { stdout: "", stderr: "" };
  };
  return { calls, execFile };
}

test("pullImage retries transient failures with backoff and a per-attempt timeout", async () => {
  const sleeps: number[] = [];
  const logs: string[] = [];
  const { calls, execFile } = scriptedPull([
    pullFailure("toomanyrequests: You have reached your pull rate limit."),
    pullFailure("", { timedOut: true }),
  ]);

  await pullImage(image, {
    execFile,
    docker: "podman",
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: (message) => logs.push(message),
  });

  // The timed-out attempt also seeds the layers once before the retry.
  assert.deepEqual(
    calls,
    [image, image, seed, image].map((reference) => ({
      command: "podman",
      args: ["pull", reference],
      options: { timeoutMs: 120_000 },
    })),
  );
  assert.deepEqual(sleeps, [5_000, 10_000]);
  assert.ok(logs[1] !== undefined && logs[3] !== undefined);
  assert.match(logs[1], /toomanyrequests.*attempt 2\/4/);
  assert.match(logs[3], /timed out after 120000 ms.*attempt 3\/4/);
});

test("pullImage retains bounded layer progress from actual timed-out children through the final attempt", async (t) => {
  const directory = await temporaryDirectory(t, "image-pull-progress-");
  const docker = join(directory, "docker");
  // A real child produces Docker-shaped progress and unrelated private text, then
  // hangs. Docker suppresses numeric progress on pipes; use its plain status lines.
  // Node owns the timeout and captures both pipes; no registry is contacted.
  await writeFile(
    docker,
    `#!${process.execPath}
process.stdout.write("aaaaaaaaaaaa: Pull complete\\n" + "x".repeat(40000) + "\\n");
for (let index = 0; index < 10; index++) {
  process.stdout.write(index.toString(16).padStart(12, "0") + ": Downloading\\r");
}
process.stdout.write("000000000009: Download complete\\n");
process.stderr.write("bbbbbbbbbbbb: Extracting\\n");
process.stderr.write("cccccccccccc: Downloading https://example.invalid/private-marker\\n");
process.stderr.write("dddddddddddd: Sending private-marker\\n");
process.stderr.write("\\x1b[31meeeeeeeeeeee: Pull complete\\x1b[0m\\n");
process.stderr.write("ffffffffffff: Downloading 12345678901234567890MB/2MB\\n");
setInterval(() => {}, 1000);
`,
    { mode: 0o700 },
  );
  const runChild = promisify(execFileCallback);
  const failures: Error[] = [];
  const logs: string[] = [];
  await assert.rejects(
    pullImage(image, {
      docker,
      attempts: 2,
      firstDelayMs: 1,
      attemptTimeoutMs: 1_000,
      execFile: async (command, args, { timeoutMs }) => {
        try {
          return await runChild(command, args, { timeout: timeoutMs });
        } catch (error) {
          // Adapt Node's actual timeout marker to the caller's existing contract.
          assert.ok(
            error instanceof Error &&
              "killed" in error &&
              typeof error.killed === "boolean" &&
              "signal" in error &&
              (typeof error.signal === "string" || error.signal === null),
          );
          Object.assign(error, { timedOut: error.killed });
          failures.push(error);
          throw error;
        }
      },
      log: (message) => logs.push(message),
    }),
    (error) => error === failures.at(-1),
  );
  // Attempt 1, the seed it starts and attempt 2 each ran as a real child and timed out.
  assert.equal(failures.length, 3);
  assert.ok(
    failures.every(
      (error) =>
        "killed" in error && error.killed && "signal" in error && error.signal === "SIGTERM",
    ),
  );
  const seedFailures = logs.filter((line) => line.startsWith(`Seeding layers from ${seed} failed`));
  assert.equal(seedFailures.length, 1);
  // The seed's diagnostic keeps the same bounded, private-text-free layer progress.
  assert.match(seedFailures[0]!, /\(timeout\); 9 of 11 layers still downloading; /);
  assert.doesNotMatch(seedFailures[0]!, /aaaaaaaaaaaa|private-marker|https:|12345678901234567890/);
  const diagnostics = logs.filter((line) => line.startsWith("Image pull attempt "));
  assert.equal(diagnostics.length, 2, "retain the final attempt even when no retry follows");
  for (const [index, diagnostic] of diagnostics.entries()) {
    assert.match(
      diagnostic,
      new RegExp(`attempt ${index + 1}/2 failed after \\d+ ms \\(timeout\\)`),
    );
    // Nine layers still download; the eight unchanged longest are named.
    assert.match(diagnostic, /; 9 of 11 layers still downloading; 000000000000: Downloading;/);
    assert.match(diagnostic, /000000000007: Downloading$/);
    assert.doesNotMatch(diagnostic, /000000000008|000000000009|bbbbbbbbbbbb/);
    assert.equal([...diagnostic.matchAll(/[a-f0-9]{12}: /g)].length, 8);
    assert.doesNotMatch(diagnostic, /aaaaaaaaaaaa|private-marker|https:|12345678901234567890/);
    assert.equal(diagnostic.includes(String.fromCharCode(27)), false);
    assert.ok(diagnostic.length < 1_000);
  }
});

test("pullImage never reports a truncated line as layer progress", async () => {
  const complete = "\nbbbbbbbbbbbb: Pull complete\n";
  for (const encode of [(value: string) => value, (value: string) => Buffer.from(value)]) {
    for (const [prefix, first, retained] of [
      ["a".repeat(20), `${"a".repeat(44)}: Downloading`, false],
      ["unrelated-prefix ", "cccccccccccc: Downloading", false],
      ["unrelated-prefix\n", "cccccccccccc: Downloading", true],
      ["unrelated-prefix\r", "cccccccccccc: Downloading", true],
    ] as const) {
      // The retained 32 KiB starts either inside a line or exactly at its boundary.
      const tail =
        first + "\n" + "x".repeat(32_768 - first.length - 1 - complete.length) + complete;
      for (const stream of ["stdout", "stderr"]) {
        const logs: string[] = [];
        const failure = pullFailure("", { [stream]: encode(prefix + tail) });
        await assert.rejects(
          pullImage(image, {
            ...scriptedPull([failure]),
            attempts: 1,
            log: (message) => logs.push(message),
          }),
          (error) => error === failure,
        );
        assert.equal(logs.length, 1);
        assert.ok(logs[0] !== undefined);
        const progress = logs[0].split("; ").slice(2);
        assert.deepEqual(progress, [...(retained ? [first] : []), "bbbbbbbbbbbb: Pull complete"]);
      }
    }
  }
});

test("pullImage names the layer a timed-out pull still waits on after later layers finish", async () => {
  // The shape of a stalled CI pull: one layer never leaves "Pulling fs layer"
  // while ten others download and unpack after it.
  const finished = Array.from({ length: 10 }, (_, index) => {
    const layer = (index + 1).toString(16).padStart(12, "0");
    return `${layer}: Download complete\n${layer}: Pull complete\n`;
  });
  const stdout = `aaaaaaaaaaaa: Pulling fs layer\n${finished.join("")}`;
  const logs: string[] = [];
  const failure = pullFailure("", { timedOut: true, stdout });
  await assert.rejects(
    pullImage(image, {
      ...scriptedPull([failure]),
      attempts: 1,
      log: (message) => logs.push(message),
    }),
    (error) => error === failure,
  );
  assert.equal(logs.length, 1);
  const progress = logs[0]!.split("; ").slice(1);
  assert.deepEqual(progress.slice(0, 3), [
    "1 of 11 layers still downloading",
    "aaaaaaaaaaaa: Pulling fs layer",
    "00000000000a: Pull complete",
  ]);
  assert.equal(progress.length, 9);
});

test("pullImage preserves its terminal failure when the diagnostic sink throws", async () => {
  const failure = pullFailure("", { timedOut: true, stdout: "aaaaaaaaaaaa: Downloading\n" });
  const execution = scriptedPull([failure]);
  await assert.rejects(
    pullImage(image, {
      ...execution,
      attempts: 1,
      log: () => {
        throw new Error("diagnostic sink unavailable");
      },
    }),
    (error) => error === failure,
  );
  assert.equal(execution.calls.length, 1);
});

test("pullImage fails a permanent failure on the first attempt with the original error", async () => {
  const failure = pullFailure("manifest unknown: manifest unknown");
  const { calls, execFile } = scriptedPull([failure]);

  await assert.rejects(
    pullImage(image, { execFile, sleep: async () => assert.fail("must not retry") }),
    (error) => error === failure,
  );
  assert.equal(calls.length, 1);
});

test("pullImage stops at its attempt limit and its retry budget", async () => {
  const outage = () => pullFailure("received unexpected HTTP status: 503 Service Unavailable");
  const limited = scriptedPull([outage(), outage(), outage(), outage(), outage()]);
  await assert.rejects(
    pullImage(image, { execFile: limited.execFile, sleep: async () => {}, log: () => {} }),
    /503 Service Unavailable/,
  );
  assert.equal(limited.calls.length, 4);

  // With an instant sleep, the second backoff (10 s) alone passes an 8 s budget.
  const budgeted = scriptedPull([outage(), outage(), outage()]);
  await assert.rejects(
    pullImage(image, {
      execFile: budgeted.execFile,
      budgetMs: 8_000,
      sleep: async () => {},
      log: () => {},
    }),
    /503/,
  );
  assert.equal(budgeted.calls.length, 2);
});

test("pullImage seeds a timed-out Docker Hub pull once from mirror.gcr.io by digest after the backoff, then retries the original", async () => {
  // The 11-19 CI stalls: one large layer stayed stuck through all four attempts.
  const logs: string[] = [];
  const { calls, execFile } = scriptedPull([
    pullFailure("", { timedOut: true }),
    undefined, // the seed
    pullFailure("", { timedOut: true }),
  ]);
  // The number of commands run when each backoff starts.
  const backoffs: [commands: number, ms: number][] = [];
  await pullImage(image, {
    execFile,
    sleep: async (ms) => {
      backoffs.push([calls.length, ms]);
    },
    log: (message) => logs.push(message),
  });

  // The seed starts after the backoff, when the killed attempt's transfer has been
  // cancelled, so it cannot join that stalled transfer.
  assert.deepEqual(backoffs, [
    [1, 5_000],
    [3, 10_000],
  ]);
  // One seed, without the tag and with the original digest; every attempt pulls the
  // original reference, so callers get the image from its own registry.
  assert.deepEqual(
    calls.map(({ args }) => args),
    [
      ["pull", image],
      ["pull", seed],
      ["pull", image],
      ["pull", image],
    ],
  );
  assert.equal(calls[1]?.options.timeoutMs, 120_000);
  assert.ok(logs.includes(`Seeding layers from ${seed} (same digest, 120000 ms limit)`));
  assert.ok(logs.some((line) => line.startsWith(`Seeded layers from ${seed} in `)));
});

test("pullImage seeds only a digest-pinned docker.io reference, and only after a timeout", async () => {
  const pinned = `sha256:${"a".repeat(64)}`;
  const cases: [reference: string, seed?: string | undefined, failure?: Error][] = [
    [image, seed, pullFailure("", { timedOut: true })],
    // Official images live under library/ on the mirror.
    [`docker.io/postgres:16.15@${pinned}`, `mirror.gcr.io/library/postgres@${pinned}`],
    [`docker.io/library/postgres@${pinned}`, `mirror.gcr.io/library/postgres@${pinned}`],
    // A tag names no fixed content, and another registry has its own copy or none.
    ["docker.io/otel/opentelemetry-collector-contrib:0.159.0"],
    [`otel/opentelemetry-collector-contrib:0.159.0@${pinned}`],
    [`ghcr.io/open-telemetry/opentelemetry-collector-contrib:0.159.0@${pinned}`],
    [`quay.io/keycloak/keycloak:26.4.0@${pinned}`],
    [`registry.example/docker.io/library/postgres@${pinned}`],
    // A failure the registry answered is retried at once, without a seed.
    [image, undefined, pullFailure("received unexpected HTTP status: 503 Service Unavailable")],
    [image, undefined, pullFailure("toomanyrequests: You have reached your pull rate limit.")],
  ];
  for (const [reference, expected, failure] of cases) {
    const { calls, execFile } = scriptedPull([failure ?? pullFailure("", { timedOut: true })]);
    await pullImage(reference, { execFile, sleep: async () => {}, log: () => {} });
    assert.deepEqual(
      calls.map(({ args }) => args),
      [["pull", reference], ...(expected ? [["pull", expected]] : []), ["pull", reference]],
      reference,
    );
  }
});

test("a failed seed changes neither the pull's error nor its retries nor its budget", async (t) => {
  // Each backoff advances the clock the budget is measured on.
  t.mock.timers.enable({ apis: ["Date"] });
  const sleepOnClock = async (ms: number) => {
    t.mock.timers.tick(ms);
  };
  for (const seedFailure of [
    pullFailure("Error response from daemon: manifest unknown: manifest unknown"),
    pullFailure("", { timedOut: true }),
  ]) {
    // A permanent-looking seed error must not stop the retries of the original.
    const failures = [1, 2, 3, 4].map(() => pullFailure("", { timedOut: true }));
    const sleeps: number[] = [];
    const logs: string[] = [];
    const exhausted = scriptedPull([failures[0]!, seedFailure, ...failures.slice(1)]);
    await assert.rejects(
      pullImage(image, {
        execFile: exhausted.execFile,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        log: (message) => logs.push(message),
      }),
      (error) => error === failures[3],
    );
    assert.deepEqual(
      exhausted.calls.map(({ args }) => args[1]),
      [image, seed, image, image, image],
    );
    assert.deepEqual(sleeps, [5_000, 10_000, 20_000]);
    assert.ok(logs.some((line) => line.startsWith(`Seeding layers from ${seed} failed after `)));

    // The seed gets only the time left before the retry must start, here 15 s of a 20 s
    // budget after the 5 s backoff, and the retries still run as without a seed.
    const budgeted = scriptedPull([failures[0]!, seedFailure, failures[1]!, failures[2]!]);
    await assert.rejects(
      pullImage(image, {
        execFile: budgeted.execFile,
        budgetMs: 20_000,
        sleep: sleepOnClock,
        log: () => {},
      }),
      (error) => error === failures[2],
    );
    assert.deepEqual(
      budgeted.calls.map(({ args }) => args[1]),
      [image, seed, image, image],
    );
    assert.equal(budgeted.calls[1]?.options.timeoutMs, 15_000);
  }
});

test("pullImage skips a seed the budget would cut below 10 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  // 7 s of a 12 s budget are left after the 5 s backoff: no seed, the same retry.
  const failures = [1, 2, 3].map(() => pullFailure("", { timedOut: true }));
  const { calls, execFile } = scriptedPull(failures);
  const error = await pullImage(image, {
    execFile,
    budgetMs: 12_000,
    sleep: async (ms) => t.mock.timers.tick(ms),
    log: () => {},
  }).catch((rejection: unknown) => rejection);
  assert.deepEqual(
    calls.map(({ args }) => args),
    [
      ["pull", image],
      ["pull", image],
    ],
  );
  assert.equal(error, failures[1]);
});

async function flakyServer(t: TestContext, handlers: RequestListener[]) {
  let requests = 0;
  const server = createServer((request, response) => {
    const handler = handlers[Math.min(requests, handlers.length - 1)];
    requests += 1;
    assert.ok(handler);
    handler(request, response);
  });
  return {
    url: `http://127.0.0.1:${await listen(t, server)}/artifact.yaml`,
    requests: () => requests,
  };
}

const answer =
  (status: number, body = ""): RequestListener =>
  (_request, response) => {
    response.writeHead(status, { "content-type": "text/plain" });
    response.end(body);
  };
const reset = (request: IncomingMessage) => request.socket.destroy();
const hang = () => {};
const quick = { firstDelayMs: 1, attemptTimeoutMs: 1_000 };

async function readManifestFile(path: string) {
  // Reopen the current pathname after each download, including atomic replacement.
  const file = await open(path, "r");
  try {
    return { contents: await file.readFile("utf8"), mode: (await file.stat()).mode & 0o777 };
  } finally {
    await file.close();
  }
}

test("pinned manifests retry transient downloads and publish only verified private bytes", async (t) => {
  const directory = await temporaryDirectory(t, "pinned-manifest-");
  const body = "kind: Namespace\nmetadata:\n  name: pinned-manifest\n";
  const artifact = {
    name: "Agent Sandbox",
    version: "test",
    path: "sandbox.yaml",
    sha256: createHash("sha256").update(body).digest("hex"),
  };
  const destination = join(directory, artifact.path);

  // A reset and a release-server outage must not publish a partial manifest.
  const server = await flakyServer(t, [reset, answer(504), answer(200, body)]);
  assert.equal(
    await downloadPinnedArtifact({ artifact: { ...artifact, url: server.url }, directory }),
    destination,
  );
  assert.equal(server.requests(), 3);
  assert.deepEqual(await readManifestFile(destination), { contents: body, mode: 0o600 });

  // Reusing verified bytes must also restore the manifest's private mode.
  await chmod(destination, 0o644);
  await downloadPinnedArtifact({ artifact: { ...artifact, url: server.url }, directory });
  assert.equal(server.requests(), 3);
  assert.deepEqual(await readManifestFile(destination), { contents: body, mode: 0o600 });

  // An invalid cached file is replaced only after the new bytes pass the pin.
  await writeFile(destination, "previous unverified bytes");
  const corrupt = await flakyServer(t, [answer(200, "wrong digest"), answer(200, body)]);
  await assert.rejects(
    downloadPinnedArtifact({ artifact: { ...artifact, url: corrupt.url }, directory }),
    /SHA256 mismatch/,
  );
  assert.equal(corrupt.requests(), 1);
  assert.deepEqual(await readManifestFile(destination), {
    contents: "previous unverified bytes",
    mode: 0o600,
  });

  const denied = await flakyServer(t, [answer(403), answer(200, body)]);
  await assert.rejects(
    downloadPinnedArtifact({ artifact: { ...artifact, url: denied.url }, directory }),
    /HTTP 403 after 1 attempt/,
  );
  assert.equal(denied.requests(), 1);
  assert.deepEqual(await readManifestFile(destination), {
    contents: "previous unverified bytes",
    mode: 0o600,
  });
});

test("pinned manifests bound cached files and chunked responses before verification", async (t) => {
  const directory = await temporaryDirectory(t, "bounded-manifest-");
  const artifact = {
    name: "Agent Sandbox",
    version: "test",
    path: "sandbox.yaml",
    sha256: createHash("sha256").update("small manifest").digest("hex"),
  };
  const destination = join(directory, artifact.path);
  const server = await flakyServer(t, [answer(200, "small manifest")]);
  await writeFile(destination, "");
  await truncate(destination, 32 * 1024 * 1024 + 1);
  await assert.rejects(
    downloadPinnedArtifact({ artifact: { ...artifact, url: server.url }, directory }),
    /manifest exceeds its size limit/,
  );
  assert.equal(server.requests(), 0, "an oversized cache fails before a download");

  // Without Content-Length, the reader must enforce the limit as bytes arrive.
  const oversized = await flakyServer(t, [
    (_request, response) => {
      const chunk = Buffer.alloc(1024 * 1024, "x");
      for (let index = 0; index < 33; index += 1) {
        response.write(chunk);
      }
      response.end();
    },
  ]);
  await assert.rejects(
    downloadPinnedArtifact({
      artifact: { ...artifact, path: "download.yaml", url: oversized.url },
      directory,
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /Agent Sandbox download failed: manifest exceeds its 32 MiB size limit/,
      );
      assert.ok(error.cause instanceof Error);
      assert.match(error.cause.message, /manifest exceeds its size limit/);
      return true;
    },
  );
  assert.equal(oversized.requests(), 1, "oversized content is not retried");
  await assert.rejects(stat(join(directory, "download.yaml")), { code: "ENOENT" });

  // Custom maxBytes bounds both streamed responses and cached files.
  const customOversized = await flakyServer(t, [answer(200, "0123456789abcdefX")]);
  await assert.rejects(
    downloadPinnedArtifact({
      artifact: { ...artifact, path: "custom.bin", url: customOversized.url },
      directory,
      maxBytes: 16,
    }),
    /Agent Sandbox download failed: manifest exceeds its 16 bytes size limit/,
  );
  assert.equal(customOversized.requests(), 1);
  await assert.rejects(stat(join(directory, "custom.bin")), { code: "ENOENT" });
});

test("fetchPinnedBytes retries 5xx, 618, resets and timeouts, then returns the body", async (t) => {
  const server = await flakyServer(t, [
    answer(503),
    answer(618),
    reset,
    hang,
    answer(200, "pinned"),
  ]);

  const data = await fetchPinnedBytes({ name: "artifact", url: server.url }, quick);

  assert.equal(data.toString(), "pinned");
  assert.equal(server.requests(), 5);
});

test("fetchPinnedBytes fails a 404 at once", async (t) => {
  const server = await flakyServer(t, [answer(404), answer(200, "late")]);

  await assert.rejects(
    fetchPinnedBytes({ name: "artifact", url: server.url }, quick),
    /artifact download failed: HTTP 404 after 1 attempt\(s\)/,
  );
  assert.equal(server.requests(), 1);
});

test("fetchPinnedBytes keeps the original error and does not retry non-network errors", async () => {
  await assert.rejects(
    fetchPinnedBytes({ name: "artifact", url: "not a url" }, quick),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /artifact download failed: .* after 1 attempt\(s\)/);
      assert.ok(error.cause instanceof TypeError);
      return true;
    },
  );
});

test("fetchPinnedBytes keeps the last network error as cause when retries run out", async (t) => {
  const server = await flakyServer(t, [reset]);

  await assert.rejects(
    fetchPinnedBytes({ name: "artifact", url: server.url }, { ...quick, attempts: 2 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /after 2 attempt\(s\)/);
      assert.equal(isTransientFetchError(error.cause), true);
      return true;
    },
  );
  assert.equal(server.requests(), 2);
});

test("fetch error classification retries only connection and timeout failures", () => {
  const wrapped = (code: string) =>
    new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
  for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"]) {
    assert.equal(isTransientFetchError(wrapped(code)), true, code);
  }
  const multiAddress = new TypeError("fetch failed", {
    cause: new AggregateError([Object.assign(new Error("refused"), { code: "ECONNREFUSED" })]),
  });
  assert.equal(isTransientFetchError(multiAddress), true);
  assert.equal(
    isTransientFetchError(new DOMException("The operation timed out.", "TimeoutError")),
    true,
  );
  for (const code of ["CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_INVALID_URL"]) {
    assert.equal(isTransientFetchError(wrapped(code)), false, code);
  }
  assert.equal(isTransientFetchError(new TypeError("fetch failed")), false);
  assert.equal(isTransientFetchError(new RangeError("bad option")), false);
});
