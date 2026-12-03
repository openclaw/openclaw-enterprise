import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, readdir, rm, open, writeFile } from "node:fs/promises";
import { readdirSync, statSync, symlinkSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { machine } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const script = resolve(
  fileURLToPath(new URL("../../scripts/ci/download-pinned.sh", import.meta.url)),
);
const body = Buffer.alloc(16 * 1024, "pinned-tool-bytes ");
const sha256 = createHash("sha256").update(body).digest("hex");
const half = body.length / 2;

// Serves `body` on 127.0.0.1. `plan(request number)` picks how each request
// is answered: "fast" sends it at once and honors a `Range: bytes=N-` resume
// with 206; "no-range" sends it whole and ignores Range; "half" sends the
// first half, then holds the connection open; "trickle" sends the next 4 bytes
// each second and never finishes.
type ServerMode = "fast" | "no-range" | "half" | "truncated" | "trickle" | "missing" | "edge-618";
interface CommandResult {
  code: string | number;
  stdout: string;
  stderr: string;
}

async function startFixture(t: TestContext, server: Server) {
  const port = await listen(t, server);
  const dir = await temporaryDirectory(t, "ci-download-pinned-");
  return { origin: `http://127.0.0.1:${port}`, dir };
}

async function startServer(t: TestContext, plan: (requestNumber: number) => ServerMode) {
  const requests: (string | undefined)[] = [];
  const ranges: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    ranges.push(request.headers.range);
    const mode = plan(requests.length);
    if (mode === "missing") {
      response.writeHead(404);
      response.end();
      return;
    }
    if (mode === "edge-618") {
      response.writeHead(618);
      response.end();
      return;
    }
    const resumeAt = Number(/^bytes=(\d+)-$/.exec(request.headers.range ?? "")?.[1] ?? 0);
    if (mode === "fast" && resumeAt > 0) {
      response.writeHead(206, {
        "content-length": body.length - resumeAt,
        "content-range": `bytes ${resumeAt}-${body.length - 1}/${body.length}`,
      });
      response.end(body.subarray(resumeAt));
      return;
    }
    if (mode === "truncated") {
      response.writeHead(200, { "content-length": body.length, connection: "close" });
      response.end(body.subarray(0, half));
      return;
    }
    response.writeHead(200, { "content-length": body.length });
    // Send the headers now, so a trickle's first second already counts as a 200.
    response.flushHeaders();
    if (mode === "fast" || mode === "no-range") {
      response.end(body);
      return;
    }
    if (mode === "half") {
      response.write(body.subarray(0, half));
      return;
    }
    let sent = 0;
    const timer = setInterval(() => {
      response.write(body.subarray(sent, sent + 4));
      sent += 4;
    }, 1000);
    response.on("close", () => clearInterval(timer));
  });
  const { origin, dir } = await startFixture(t, server);
  return {
    url: `${origin}/tool`,
    destination: join(dir, "tool"),
    requests,
    ranges,
    dir,
  };
}

function download(
  url: string,
  destination: string,
  checksum: string,
  env: NodeJS.ProcessEnv = {},
  creationMask = "022",
  cache?: string,
  existing?: string,
  mode?: string,
) {
  return new Promise<CommandResult>((resolveRun) => {
    execFile(
      "bash",
      [
        "-c",
        'umask "$1"; shift; exec bash "$@"',
        "download-pinned-test",
        creationMask,
        script,
        url,
        destination,
        checksum,
        ...(cache || existing || mode ? [cache ?? ""] : []),
        ...(existing || mode ? [existing ?? ""] : []),
        ...(mode ? [mode] : []),
      ],
      {
        env: { ...process.env, NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", ...env },
        timeout: 30_000,
      },
      (error, stdout, stderr) =>
        resolveRun({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
    );
  });
}

// Observe bytes and permissions through the same opened file, rather than
// combining path-based metadata checks with later accesses to that path.
async function readTool(path: string) {
  const file = await open(path, "r");
  try {
    return { bytes: await file.readFile(), mode: (await file.stat()).mode & 0o7777 };
  } finally {
    await file.close();
  }
}

// Record the requested delays without waiting for them. Stall and deadline cases still use the real clock.
async function downloadCheckingBackoff(
  url: string,
  destination: string,
  delays: number[],
  env: NodeJS.ProcessEnv = {},
) {
  const dir = dirname(destination);
  const sleep = join(dir, "sleep");
  await writeFile(sleep, '#!/bin/sh\necho "$*" >> "$0.calls"\n', { mode: 0o755 });
  const result = await download(url, destination, sha256, {
    ...env,
    PATH: `${dir}:${process.env.PATH}`,
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(await readFile(`${sleep}.calls`, "utf8"), `${delays.join("\n")}\n`);
  return result;
}

const fastAbort = { DOWNLOAD_PINNED_SPEED_LIMIT: "1000", DOWNLOAD_PINNED_SPEED_TIME: "2" };

test("HTTP 618 is retried and checksum-verified once the release edge recovers", async (t) => {
  const { url, destination, requests } = await startServer(t, (n) =>
    n === 1 ? "edge-618" : "fast",
  );
  const result = await downloadCheckingBackoff(url, destination, [2]);
  assert.equal(requests.length, 2);
  assert.match(result.stderr, /Transient download failure \(curl exit 22, HTTP 618\)/);
  assert.match(result.stdout, /: OK$/m);
  assert.deepEqual(await readFile(destination), body);
});

test("a stalled download is cut off and retried, then checksum-verified", async (t) => {
  const { url, destination, requests } = await startServer(t, (n) =>
    n === 1 ? "trickle" : "fast",
  );
  const started = Date.now();
  const result = await download(url, destination, sha256, fastAbort);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 2);
  assert.match(result.stderr, /Transient download failure \(curl exit 28, HTTP 200\)/);
  assert.match(result.stdout, /: OK$/m);
  assert.deepEqual(await readFile(destination), body);
  // The stall ends after the speed window, not at the 300 s attempt cap.
  assert.ok(Date.now() - started < 20_000, `took ${Date.now() - started} ms`);
});

// The attempt cap (3 s here, 300 s on CI) ends an attempt that is still moving
// data, after the 4 s retry budget would have run out. On CI, dl.k8s.io sent
// kubectl at about 140 KB/s, so one attempt got about 42 of its 59 MB.
const cappedAttempt = { DOWNLOAD_PINNED_MAX_TIME: "3", DOWNLOAD_PINNED_RETRY_BUDGET: "4" };

test("an attempt cut off with bytes received is retried and resumes from them", async (t) => {
  const { url, destination, requests, ranges } = await startServer(t, (n) =>
    n === 1 ? "half" : "fast",
  );
  const result = await download(url, destination, sha256, cappedAttempt);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 2);
  assert.match(
    result.stderr,
    /curl exit 28, HTTP 200\); retrying in 2s \(attempt 2\/8, resuming at byte 8192\)/,
  );
  // The retry asks only for the missing half, and the joined file passes the checksum.
  assert.deepEqual(ranges, [undefined, `bytes=${half}-`]);
  assert.match(result.stdout, /: OK$/m);
  assert.deepEqual(await readFile(destination), body);
});

test("a server that ignores the resume request gets a fresh download", async (t) => {
  const { url, destination, requests, ranges } = await startServer(t, (n) =>
    n === 1 ? "truncated" : n === 2 ? "no-range" : "fast",
  );
  const result = await downloadCheckingBackoff(url, destination, [2, 4], {
    DOWNLOAD_PINNED_MAX_TIME: "3",
  });
  assert.equal(requests.length, 3);
  assert.match(result.stderr, /curl exit 18, HTTP 200/);
  assert.match(result.stderr, /Server refused to resume at byte 8192; starting over/);
  // A 200 answer to a resume is never appended to the partial file.
  assert.deepEqual(ranges, [undefined, `bytes=${half}-`, undefined]);
  assert.deepEqual(await readFile(destination), body);
});

test("a slow but moving download above the floor is not cut off", async (t) => {
  const { url, destination, requests, dir } = await startServer(t, () => "fast");
  // Let curl pace the response, so a delayed server timer cannot turn it into a stall.
  await writeFile(join(dir, ".curlrc"), "limit-rate = 4096\n");
  const started = performance.now();
  const result = await download(url, destination, sha256, {
    ...fastAbort,
    CURL_HOME: dir,
    DOWNLOAD_PINNED_SPEED_TIME: "1",
  });
  const elapsed = performance.now() - started;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /Transient download failure/);
  assert.ok(elapsed >= 2000, `expected at least two speed windows, took ${elapsed} ms`);
});

test("downloads publish only verified bytes and preserve existing tools on failure", async (t) => {
  let mode: ServerMode = "fast";
  const { url, destination, requests, dir } = await startServer(t, () => mode);
  const ok = await download(url, destination, sha256);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(requests.length, 1);
  const first = await readTool(destination);
  assert.deepEqual(first.bytes, body);
  assert.equal(first.mode, 0o644);

  const previous = Buffer.from("#!/bin/sh\nprintf old-tool\n");
  await writeFile(destination, previous);
  await chmod(destination, 0o755);
  const bad = await download(url, destination, "0".repeat(64));
  assert.notEqual(bad.code, 0);
  assert.equal(requests.length, 2);
  assert.doesNotMatch(bad.stderr, /Transient download failure/);
  const rejected = await readTool(destination);
  assert.ok(rejected.bytes.equals(previous), "failed download replaced the tool");
  assert.equal(rejected.mode, 0o755);
  assert.deepEqual(await readdir(dir), ["tool"]);

  const replacement = await download(url, destination, sha256);
  assert.equal(replacement.code, 0, replacement.stderr);
  const published = await readTool(destination);
  assert.deepEqual(published.bytes, body);
  assert.equal(published.mode, 0o755);
  assert.deepEqual(await readdir(dir), ["tool"]);

  await rm(destination);
  const absent = await download(url, destination, "0".repeat(64));
  assert.notEqual(absent.code, 0);
  assert.deepEqual(await readdir(dir), []);

  mode = "missing";
  await writeFile(destination, previous);
  await chmod(destination, 0o755);
  const missing = await download(url, destination, sha256);
  assert.equal(missing.code, 22);
  assert.equal(requests.length, 5);
  const retained = await readTool(destination);
  assert.ok(retained.bytes.equals(previous));
  assert.equal(retained.mode, 0o755);
  assert.deepEqual(await readdir(dir), ["tool"]);

  mode = "fast";
  await rm(destination);
  const restrictive = await download(url, destination, sha256, {}, "077");
  assert.equal(restrictive.code, 0, restrictive.stderr);
  const privateTool = await readTool(destination);
  assert.deepEqual(privateTool.bytes, body);
  assert.equal(privateTool.mode, 0o600);
  assert.deepEqual(await readdir(dir), ["tool"]);

  // Replacing an old executable must not grant its setuid/setgid privileges
  // to new bytes. A failed download still leaves the old file untouched.
  await writeFile(destination, previous);
  await chmod(destination, 0o6755);
  const privilegedFailure = await download(url, destination, "0".repeat(64));
  assert.notEqual(privilegedFailure.code, 0);
  const privilegedRetained = await readTool(destination);
  assert.equal(privilegedRetained.mode, 0o6755);
  assert.deepEqual(privilegedRetained.bytes, previous);
  const unprivilegedReplacement = await download(url, destination, sha256);
  assert.equal(unprivilegedReplacement.code, 0, unprivilegedReplacement.stderr);
  const unprivileged = await readTool(destination);
  assert.equal(unprivileged.mode, 0o755);
  assert.deepEqual(unprivileged.bytes, body);
});

// The local server represents transport only; the real shell and checksum tools
// decide whether restored bytes can be published.
test("a verified cached download works offline and an empty cache is populated", async (t) => {
  const { url, destination, requests, dir } = await startServer(t, (n) =>
    n === 1 ? "fast" : "missing",
  );
  const cache = join(dir, "cache");
  const cold = await download(url, destination, sha256, {}, "022", cache);
  assert.equal(cold.code, 0, cold.stderr);
  assert.equal(requests.length, 1);
  assert.deepEqual(await readFile(join(cache, sha256)), body);
  await rm(destination);
  const hit = await download(url, destination, sha256, {}, "022", cache);
  assert.equal(hit.code, 0, hit.stderr);
  assert.deepEqual(await readFile(destination), body);
  assert.equal(requests.length, 1);
});

test("corrupt cache falls back to pinned transport and failed transport preserves the destination", async (t) => {
  let mode: ServerMode = "missing";
  const { url, destination, requests, dir } = await startServer(t, () => mode);
  const cache = join(dir, "cache");
  await mkdir(cache);
  await writeFile(join(cache, sha256), "untrusted cached bytes");
  await writeFile(destination, "previous tool");
  const refused = await download(url, destination, sha256, {}, "022", cache, destination);
  assert.equal(refused.code, 22, refused.stderr);
  assert.equal(await readFile(destination, "utf8"), "previous tool");
  assert.equal(requests.length, 1);
  mode = "fast";
  const recovered = await download(url, destination, sha256, {}, "022", cache, destination);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(requests.length, 2);
  assert.deepEqual(await readFile(destination), body);
  assert.deepEqual(await readFile(join(cache, sha256)), body);
});

test("unavailable cache storage does not block the pinned download", async (t) => {
  const { url, destination, requests, dir } = await startServer(t, () => "fast");
  const cache = join(dir, "not-a-directory");
  await writeFile(cache, "occupied");
  const result = await download(url, destination, sha256, {}, "022", cache);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 1);
  assert.deepEqual(await readFile(destination), body);
  assert.equal(await readFile(cache, "utf8"), "occupied");
});

test("a checksum-valid installed candidate is reused offline without a cache", async (t) => {
  const { destination, requests, dir } = await startServer(t, () => "missing");
  const installed = join(dir, "installed");
  await writeFile(installed, body, { mode: 0o555 });
  const result = await download(
    "http://127.0.0.1:1/unreachable",
    destination,
    sha256,
    {},
    "022",
    undefined,
    installed,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(requests.length, 0);
  assert.deepEqual(await readFile(destination), body);
  assert.deepEqual(await readFile(installed), body);
  // Tool callers publish executable permissions atomically, even with a
  // writable old destination or a permissive process umask.
  for (const replace of [false, true]) {
    await rm(destination);
    if (replace) {
      await writeFile(destination, "previous tool");
      await chmod(destination, 0o666);
    }
    const executable = await download(
      "http://127.0.0.1:1/unreachable",
      destination,
      sha256,
      {},
      "0002",
      undefined,
      installed,
      "0755",
    );
    assert.equal(executable.code, 0, executable.stderr);
    const published = await readTool(destination);
    assert.equal(published.mode, 0o755);
    assert.deepEqual(published.bytes, body);
  }
});

test("a cache hit replaces a read-only tool without rewriting a read-only cache", async (t) => {
  const { destination, requests, dir } = await startServer(t, () => "missing");
  const cache = join(dir, "cache");
  await mkdir(cache);
  const entry = join(cache, sha256);
  await writeFile(entry, body, { mode: 0o444 });
  await writeFile(destination, "previous tool", { mode: 0o555 });
  await chmod(destination, 0o555);
  const before = statSync(entry);
  await chmod(cache, 0o555);
  try {
    const result = await download(
      "http://127.0.0.1:1/unreachable",
      destination,
      sha256,
      {},
      "022",
      cache,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /cache unavailable/i);
    assert.equal(requests.length, 0);
    assert.deepEqual(await readFile(destination), body);
    assert.equal(statSync(destination).mode & 0o777, 0o555);
    assert.equal(statSync(entry).ino, before.ino);
    assert.equal(statSync(entry).mtimeMs, before.mtimeMs);
  } finally {
    await chmod(cache, 0o755);
  }
});

test("a writable destination does not expose unverified staging bytes", async (t) => {
  let directory = "";
  let observedMode: number | undefined;
  // Inspect the actual staging file while real curl waits for this HTTP reply.
  const { url, destination, dir } = await startServer(t, () => {
    const temporary = readdirSync(directory).find((name) => name.startsWith("tool.download."));
    assert.ok(temporary);
    observedMode = statSync(join(directory, temporary)).mode & 0o777;
    return "fast";
  });
  directory = dir;
  await writeFile(destination, "previous tool");
  await chmod(destination, 0o666);
  const result = await download(url, destination, sha256);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(observedMode, 0o600);
  assert.deepEqual(await readFile(destination), body);
  assert.equal(statSync(destination).mode & 0o777, 0o666);
});

test("Docker-only and PostgreSQL setup check local tools without downloads", async (t) => {
  const dir = await temporaryDirectory(t, "ci-local-tools-");
  const bin = join(dir, "bin");
  const scripts = join(dir, "scripts", "ci");
  const setup = join(scripts, "setup-tools.sh");
  await mkdir(bin);
  await mkdir(scripts, { recursive: true });
  await copyFile(new URL("../../scripts/ci/setup-tools.sh", import.meta.url), setup);
  // Abort any tool download in this fixture, even if a future setup ignores its exit status.
  await writeFile(
    join(scripts, "download-pinned.sh"),
    "echo attempted > ./download-attempt\nexit 75\n",
  );
  await writeFile(
    join(bin, "docker"),
    `#!/bin/sh
[ "$*" = "version --format {{.Server.Version}}" ] || exit 64
if [ "$DOCKER_EXIT" != 0 ]; then
  echo 'Docker server unavailable' >&2
  exit "$DOCKER_EXIT"
fi
echo 29.9.2
`,
    { mode: 0o755 },
  );

  // Keep tools installed alongside Node out of the fixture's PATH.
  symlinkSync(process.execPath, join(bin, "node"));
  const runSetup = (profile: "docker-only" | "postgres", dockerExit = "0") =>
    spawnSync("/bin/bash", ["-p", setup, profile], {
      encoding: "utf8",
      env: {
        RUNNER_TEMP: dir,
        PATH: bin,
        DOCKER_EXIT: dockerExit,
      },
      timeout: 15_000,
    });
  const ready = runSetup("docker-only");
  assert.equal(ready.status, 0, ready.stderr);
  assert.match(ready.stdout, /^29\.9\.2$/m);
  const unavailable = runSetup("docker-only", "23");
  assert.equal(unavailable.status, 23, unavailable.stderr);
  assert.match(unavailable.stderr, /Docker server unavailable/);

  const missing = runSetup("postgres");
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Missing required command: jq/);
  await writeFile(join(bin, "jq"), "#!/bin/sh\nexit 64\n", { mode: 0o755 });
  const postgres = runSetup("postgres");
  assert.equal(postgres.status, 0, postgres.stderr);
  assert.match(postgres.stdout, /^29\.9\.2$/m);
  assert.ok(!(await readdir(dir)).includes("download-attempt"), "unexpected pinned tool download");
});

for (const tool of ["yq", "k3d"]) {
  test(`Linux tool setup never executes corrupt cached or existing ${tool} before verification`, async (t) => {
    const hardware = machine();
    const arch = hardware === "x86_64" ? "amd64" : "arm64";
    if (process.platform !== "linux" || !["x86_64", "aarch64", "arm64"].includes(hardware)) {
      t.skip("Linux amd64/arm64 pinned tool setup");
      return;
    }

    const { url, requests, dir } = await startServer(t, () => "fast");
    const bin = join(dir, "bin");
    const cache = join(dir, "cache");
    const scripts = join(dir, "scripts", "ci");
    await mkdir(bin);
    await mkdir(cache);
    await mkdir(scripts, { recursive: true });
    const origin = new URL(url).origin;
    const setup = join(scripts, "setup-tools.sh");
    const setupSource = await readFile(
      new URL("../../scripts/ci/setup-tools.sh", import.meta.url),
      "utf8",
    );
    // Change only transport destinations in the private setup. The real
    // system launcher, architecture selection, downloader, and tool pins run.
    const localSetup = setupSource.replaceAll(
      /https:\/\/(?:github\.com|get\.helm\.sh|dl\.k8s\.io)\//g,
      `${origin}/`,
    );
    assert.notEqual(localSetup, setupSource, "fixture did not redirect tool downloads");
    assert.doesNotMatch(localSetup, /https?:\/\/(?!127\.0\.0\.1:)/);
    await writeFile(setup, localSetup);
    await copyFile(script, join(scripts, "download-pinned.sh"));

    const install = setupSource.match(
      new RegExp(`^install_${tool}\\(\\) \\{\\n[\\s\\S]*?^\\}$`, "m"),
    )?.[0];
    const checksum = install?.match(new RegExp(`"${arch} ([a-f0-9]{64})"`))?.[1];
    assert.ok(checksum, `missing current ${tool} pin for ${arch}`);
    const version = tool === "yq" ? "4.48.1" : "5.8.3";
    const artifact =
      tool === "yq"
        ? `/mikefarah/yq/releases/download/v${version}/yq_linux_${arch}`
        : `/k3d-io/k3d/releases/download/v${version}/k3d-linux-${arch}`;
    // Record execution even if a regression reaches a probe with sanitized env.
    const recordExecution = "#!/bin/sh\nprintf executed > ./unverified-executed\n";
    const untrusted = Buffer.from(`${recordExecution}echo "${tool} version v${version}"\n`);
    const pathCanary = `${recordExecution}exit 75\n`;
    const installed = join(bin, tool);
    const cached = join(cache, checksum);
    for (const [name, text] of Object.entries({
      docker: "#!/bin/sh\necho 29.9.2\n",
      helm: "#!/bin/sh\necho v3.19.2\n",
      curl: pathCanary,
      uname: pathCanary,
      [tool]: untrusted,
    })) {
      await writeFile(join(bin, name), text, { mode: 0o755 });
    }
    await chmod(installed, 0o555);
    await writeFile(cached, untrusted, { mode: 0o755 });

    let kubectlSha256: string | undefined;
    if (tool === "k3d") {
      // Pass the prerequisite's real checksum gate with a fixture-only pin
      // so the test can reach k3d without downloading kubectl.
      const kubectl = "#!/bin/sh\nprintf 'verified fixture kubectl\\n'\n";
      kubectlSha256 = createHash("sha256").update(kubectl).digest("hex");
      await writeFile(join(bin, "kubectl"), kubectl, { mode: 0o755 });
      await writeFile(
        join(scripts, "kubectl-pins.json"),
        JSON.stringify({ version: "1.35.0", linux: { [arch]: kubectlSha256 } }),
      );
    }

    const result = await new Promise<CommandResult>((done) => {
      execFile(
        "/bin/bash",
        [setup, tool === "yq" ? "images" : "k3d"],
        {
          env: {
            RUNNER_TEMP: dir,
            CI_PINNED_TOOL_CACHE: cache,
            PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
            // Keep any unexpected download on loopback too.
            ALL_PROXY: origin,
            NO_PROXY: "127.0.0.1",
          },
          timeout: 15_000,
        },
        (error, stdout, stderr) => done({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });
    assert.ok(!(await readdir(dir)).includes("unverified-executed"), "untrusted PATH tool ran");
    assert.deepEqual(requests, [artifact]);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stdout, /: FAILED$/m);
    assert.match(result.stderr, /computed checksum did NOT match/);
    if (tool === "k3d") {
      assert.match(result.stdout, /^verified fixture kubectl$/m);
    }
    assert.deepEqual(await readTool(installed), { bytes: untrusted, mode: 0o555 });
    assert.deepEqual(await readFile(cached), untrusted);
    // The verified kubectl prerequisite is cached beside the untouched k3d entry.
    assert.deepEqual(
      (await readdir(cache)).sort(),
      [checksum, ...(kubectlSha256 ? [kubectlSha256] : [])].sort(),
    );
  });
}

test("Linux k3d setup caches verified kubectl and verifies cached bytes before reuse", async (t) => {
  const hardware = machine();
  const arch = hardware === "x86_64" ? "amd64" : "arm64";
  if (process.platform !== "linux" || !["x86_64", "aarch64", "arm64"].includes(hardware)) {
    t.skip("Linux amd64/arm64 pinned tool setup");
    return;
  }
  const kubectl = Buffer.from("#!/bin/sh\nprintf 'verified fixture kubectl\\n'\n");
  const checksum = createHash("sha256").update(kubectl).digest("hex");
  const artifact = `/release/v1.35.0/bin/linux/${arch}/kubectl`;
  const requests: (string | undefined)[] = [];
  // Serve only kubectl; k3d answers 404 so setup stops right after kubectl.
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url !== artifact) {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { "content-length": kubectl.length });
    response.end(kubectl);
  });
  const { origin, dir } = await startFixture(t, server);
  const bin = join(dir, "bin");
  const cache = join(dir, "cache");
  const scripts = join(dir, "scripts", "ci");
  await mkdir(bin);
  await mkdir(scripts, { recursive: true });
  const setupSource = await readFile(
    new URL("../../scripts/ci/setup-tools.sh", import.meta.url),
    "utf8",
  );
  const setup = join(scripts, "setup-tools.sh");
  await writeFile(
    setup,
    setupSource.replaceAll(/https:\/\/(?:github\.com|get\.helm\.sh|dl\.k8s\.io)\//g, `${origin}/`),
  );
  await copyFile(script, join(scripts, "download-pinned.sh"));
  await writeFile(
    join(scripts, "kubectl-pins.json"),
    JSON.stringify({ version: "1.35.0", linux: { [arch]: checksum } }),
  );
  await writeFile(join(bin, "docker"), "#!/bin/sh\necho 29.9.2\n", { mode: 0o755 });
  // An installed k3d beside Node can satisfy the checksum and bypass the fixture's 404.
  symlinkSync(process.execPath, join(bin, "node"));

  const setupK3d = async (withCache: boolean) => {
    // Each CI job starts with an empty tool directory.
    await rm(join(bin, "kubectl"), { force: true });
    const before = requests.length;
    const result = await new Promise<CommandResult>((done) => {
      execFile(
        "/bin/bash",
        [setup, "k3d"],
        {
          env: {
            RUNNER_TEMP: dir,
            ...(withCache ? { CI_PINNED_TOOL_CACHE: cache } : {}),
            PATH: bin,
            ALL_PROXY: origin,
            NO_PROXY: "127.0.0.1",
          },
          timeout: 15_000,
        },
        (error, stdout, stderr) => done({ code: error ? (error.code ?? 1) : 0, stdout, stderr }),
      );
    });
    // kubectl was published and ran; the k3d fixture 404 then ends setup.
    assert.match(result.stdout, /^verified fixture kubectl$/m, result.stderr);
    const fetched = requests.slice(before);
    assert.match(fetched.at(-1) ?? "", /^\/k3d-io\/k3d\/releases\/download\//);
    assert.equal(result.code, 22, result.stderr);
    assert.deepEqual(await readFile(join(bin, "kubectl")), kubectl);
    return fetched.filter((url) => url === artifact).length;
  };

  // A cold cache downloads kubectl once and stores the verified bytes.
  assert.equal(await setupK3d(true), 1);
  assert.deepEqual(await readFile(join(cache, checksum)), kubectl);
  // A filled cache makes no kubectl request.
  assert.equal(await setupK3d(true), 0);
  // Cached bytes that fail the repository checksum are replaced by a download.
  await writeFile(join(cache, checksum), "#!/bin/sh\nprintf executed > ./unverified-executed\n");
  assert.equal(await setupK3d(true), 1);
  assert.ok(!(await readdir(dir)).includes("unverified-executed"), "corrupt cached kubectl ran");
  assert.deepEqual(await readFile(join(cache, checksum)), kubectl);
  // Without a cache directory, kubectl is still downloaded and verified.
  assert.equal(await setupK3d(false), 1);
});
