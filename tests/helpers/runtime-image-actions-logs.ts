import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const dir = mkdtempSync(join(tmpdir(), "actions-"));
const key = join(dir, "key");
const cert = join(dir, "cert");
const api = "api.github.com";
const storage = "productionresultssa14.blob.core.windows.net";
const second = "results-receiver.actions.githubusercontent.com";
const marker = "openshell:resolve:env:s" + randomBytes(32).toString("hex") + "_GITHUB_TOKEN";
const signed = "/log?sig=" + randomBytes(16).toString("hex");
const calls: string[] = [];
let destination = "https://" + storage + signed;
let redirectAgain = false;
let body = "";
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=" + api,
    "-addext",
    "subjectAltName=" + [api, storage, second].map((h) => "DNS:" + h).join(","),
    "-keyout",
    key,
    "-out",
    cert,
  ],
  { stdio: "ignore" },
);
const origin = createTlsServer(
  { key: readFileSync(key), cert: readFileSync(cert) },
  (request, response) => {
    const host = request.headers.host!;
    calls.push(host);
    assert.equal(request.method, "GET");
    if (host === api) {
      assert.equal(request.url, "/repositories/76/actions/jobs/34/logs");
      assert.ok(request.headers.authorization === "Bearer " + marker);
      response.writeHead(302, { location: destination, "set-cookie": "private=fixture" }).end();
      return;
    }
    assert.equal(host, storage);
    assert.ok(request.url === signed);
    for (const header of ["authorization", "proxy-authorization", "cookie", "referer"]) {
      assert.equal(request.headers[header], undefined);
    }
    if (redirectAgain) {
      response.writeHead(302, { location: "https://" + second + "/another" }).end();
      return;
    }
    response.writeHead(200).end(body);
  },
);
// Keep the packaged CLI's public URL and certificate checks intact. The
// container has only loopback, and CONNECT routes to our TLS fixture.
const proxy = createServer();
proxy.on("connect", (request, socket) => {
  assert.ok([api, storage, second].some((host) => request.url === host + ":443"));
  socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
  origin.emit("connection", socket);
});
try {
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const skill = readFileSync("/usr/local/lib/oce/skills/github-repository-rest/SKILL.md", "utf8");
  const command = skill.match(/## Read one Actions job log[\s\S]*?```sh\n([\s\S]*?)```/u)?.[1];
  assert.ok(command);
  let summary = {
    errorLines: [2],
    diagnostics: ["TS2322 at file.ts(23,9)", "Exit code 2", "TS1005 at unknown file(6,1)"],
  };
  async function check(expected: string[], success: boolean, extra: NodeJS.ProcessEnv = {}) {
    calls.length = 0;
    const child = await promisify(execFile)("/bin/sh", ["-c", command!], {
      cwd: dir,
      env: {
        PATH: "/usr/local/bin:/usr/bin:/bin",
        HOME: dir,
        GITHUB_TOKEN: marker,
        HTTPS_PROXY: "http://127.0.0.1:" + port,
        SSL_CERT_FILE: cert,
        repository_id: "76",
        job_id: "34",
        ...extra,
      },
      timeout: 10000,
    }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      (err: { code?: number; stdout: string; stderr: string }) => err,
    );
    assert.deepEqual(calls, expected);
    assert.equal(child.code, success ? 0 : 1);
    assert.ok(!child.stderr.includes(signed) && !child.stderr.includes(marker));
    if (success) {
      assert.equal(child.stderr, "");
      assert.deepEqual(JSON.parse(child.stdout), {
        repository: "76",
        job: "34",
        ...summary,
      });
    } else {
      assert.equal(child.stdout, "");
      assert.match(child.stderr, /Could not read the Actions job log/u);
    }
  }
  const git = (args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: dir,
      env: { HOME: dir, PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" },
      stdio: "ignore",
    });
  git(["init", "--quiet"]);
  writeFileSync(join(dir, "file.ts"), "");
  git(["add", "file.ts"]);
  git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "Fixture",
  ]);
  body =
    "2026-01-01T00:00:00Z file.ts(23,9): error TS2322: " +
    signed +
    marker +
    "\n##[error]Process completed with exit code 2.\nprivate-value.ts(6,1): error TS1005: " +
    signed;
  await check([api, storage], true);
  await check([api, storage], true, {
    GITHUB_TOKEN: "ignored",
    OPENCLAW_WORKER_TOOL_DATA: JSON.stringify({ gitPlaceholder: marker }),
  });
  // Filling one output must not suppress later evidence for the other.
  const lines = Array.from({ length: 12 }, (_, i) => i + 1);
  body = [
    ...[27, 315].map((n) => "run-tests: failed file.ts:" + n + ' "' + signed + '"'),
    ...lines.map((n) => "file.ts(" + n + ",1): error TS2322: " + marker),
    ...lines.map(() => "##[error]" + signed),
    "##[error]" + marker,
  ].join("\n");
  summary = {
    diagnostics: [
      "Failed test file.ts:27",
      "Failed test file.ts:315",
      ...lines.slice(0, 10).map((n) => "TS2322 at file.ts(" + n + ",1)"),
    ],
    errorLines: lines.map((n) => n + 14),
  };
  await check([api, storage], true);
  await check([], false, { OPENCLAW_WORKER_TOOL_DATA: "{}" });
  await check([], false, { SSL_CERT_FILE: "/dev/null" });
  await check([], false, { job_id: "34/../35" });
  redirectAgain = true;
  await check([api, storage], false);
  redirectAgain = false;
  body = "x".repeat(4 * 1024 * 1024 + 1);
  await check([api, storage], false);
  for (const bad of [
    "http://" + storage,
    "https://" + storage + ".example.invalid",
    "https://productionresultssa20.blob.core.windows.net",
    "https://" + storage + ":8443",
    "https://user@" + storage,
  ]) {
    destination = bad + signed;
    await check([api], false);
  }
} finally {
  proxy.close();
  rmSync(dir, { recursive: true, force: true });
}
